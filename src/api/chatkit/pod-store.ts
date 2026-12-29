import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Quad } from '@rdfjs/types';
import {
  acknowledgeSpecification,
  isSpecificationAcknowledged,
  observeSpecification,
  readRunSpecification,
  sameSpecificationVersion,
  type RunSpecification,
  approvalResource,
  sessionResource,
  deliveryResource,
  DeliveryKind,
  DeliveryStatus,
  EvidenceKind,
  evidenceResource,
  issueResource,
  reportResource,
  ReportStatus,
  type SpecificationVersion,
  type ApprovalRow,
  type ApprovalInsert,
  type SessionInsert,
  type SessionStatus,
} from '@undefineds.co/models';
import { executionEvidenceVersion } from '../runs/WorkerReviewSpecification';
import { assertWorkerSpecificationLocation, specificationFields,
  type WorkerSpecificationInput, type WorkerSpecificationResult } from '../runs/WorkerSpecification';
import { readBoundedRepresentation } from '../runs/WorkspaceRepresentation';
import { placedWorkerEvidenceKey } from '../runs/PlacedWorkerEvidenceIdentity';
import { DEFAULT_TASK_AGENT } from '../tasks/TaskAgentBinding';
import {
  parseLocalWorkerMessageRequest, workerMessageActionId, workerMessageTextDigest,
} from '../runs/LocalWorkerMessageAdmission';
import type { LocalWorkerMessageRequest } from '../runs/LocalWorkerMessageTransport';
/**
 * Pod-based ChatKit Store
 *
 * 将 ChatKit 数据存储到 Solid Pod。
 *
 * 存储结构:
 * /.data/{chat|task}/{parent-derived-id}/
 *   index.ttl
 *     #this                           # Chat parent (meeting:LongChat)
 *     #{threadId}                     # Thread (sioc:Thread, sioc:has_parent)
 *   {yyyy}/{MM}/{dd}/messages.ttl     # Messages (meeting:Message)
 */
import { drizzle, eq, and, asc, parsePodResourceRef, renderDefaultIdTemplate, resolvePodResourceIriForDatabase } from '@undefineds.co/drizzle-solid';
import { getLoggerFor } from 'global-logger-factory';
import type {
  ChatKitStore,
  ClientToolContinuationClaim,
  EvidenceInput,
  EvidenceListFilter,
  EvidenceRecordData,
  ReportInput,
  CreateReviewReportInput,
  ReportListFilter,
  ReportPatch,
  ReportRecordData,
  LegacyTurnClaim,
  StoreContext,
} from './store';
import type {
  ThreadMetadata,
  ThreadRef,
  ThreadItem,
  Attachment,
  Page,
  StoreItemType,
  UserMessageItem,
  AssistantMessageItem,
  ClientToolCallItem,
  ThreadStatus,
} from './types';
import { generateId, getThreadIdFromRef, getThreadParent, isBaseRelativeThreadResourceId, nowTimestamp } from './types';
import {
  Chat,
  Thread,
  Message,
  MessageRole,
  MessageStatus,
  type ThreadRecord,
} from './schema';
import {
  Run,
  RunStep,
  RunStatus,
  type RunRecord,
  type RunStepRecord,
} from '../runs/schema';
import { normalizeVerifiedPodRoot } from '../ai-gateway/pod/PodBaseUrlResolver';
import { updateConditionalResource, resourceLiteral } from '../runs/ConditionalResourceDocument';
import { ormInsertQuads } from '../../shared/orm-insert-quads';
import {
  applySupervisorControl, SUPERAGENT_CONTROL_SLOT, type SupervisorControlInput, type SupervisorControlResult,
  type SupervisorWorkerMessageInput,
} from '../runs/SuperAgentControl';
import {
  createRunApprovalDeliveryMarker, isRunApprovalLabel, readRunApprovalDecision, readRunApprovalDeliveryMarker,
  runApprovalAuthorityProblem, withRunApprovalBinding, withRunApprovalReceipt, RUN_APPROVAL_DELIVERY_METADATA,
  type RunApprovalDeliveryMarker, type RunApprovalReceipt, type RunApprovalReceiptRecord,
  type RunApprovalSource, type RunApprovedApproval,
} from '../runs/RunApprovalDelivery';
import type { LocalRunDispatchReceipt, LocalRunDispatchStore, LocalRunProjectionSeed, PendingLocalRunDispatch } from '../runs/LocalRunDispatchStore';
import type { LocalPendingApproval } from '../runs/PiDurableToolRecovery';
import { mergeRunCancellation, type PersistedRunState } from '../runs/RunStateMerge';
import {
  assertCanonicalRunId, isTerminalProjection, validateRunProjection,
  type RunProjection, type RunProjectionConfirmation, type RunProjectionOutbox, type RunProjectionScope,
} from '../runs/RunProjectionOutbox';
import {
  buildRunResourceId,
  buildRunStepResourceId,
  canClaimRun,
  runFinishChanges,
  runFinishMetadataChanges,
  isRunFinishStatus,
  type RunStartInput,
  canStartClaimedRun,
  extractResourceLocalId,
  isBaseRelativeResourceId,
  isRunResourceId,
  isRunStaleAt,
  resolveDataResource as expandDataResource,
  type CreateQueuedRunResult,
  type RunListOptions,
  type RunRecordData,
  type RunStepRecordData,
  type RunStore,
} from '../runs/store';
import { decideTaskOccurrenceClaim, type TaskOccurrenceClaim, type TaskOccurrenceClaimTaskState } from '../tasks/TaskOccurrenceClaimDecision';
import { nextCronOccurrence } from '../tasks/cron';
import { parseRunnerReference, type AgentRole } from '../runs/AgentRuntimeTypes';
import { isTerminalRunStatus, type RunFinishedCallback, type TerminalRunStatus } from '../runs/RunExecutionBackend';
import { buildRunFinishedEvent } from '../runs/RunFinishedEvent';
import { placedOnceWorkerInvocation, scheduledTaskOccurrenceIdentity, scheduledTaskOccurrenceMetadataKey } from '../runs/ScheduledLocalRun';
import {
  Task,
  TaskStatus,
  TaskTriggerKind,
  type TaskRecord,
} from '../tasks/schema';
import {
  assertTaskExecutionDeviceId,
  assertWorkerTaskAdmission,
  preserveTaskWorkBinding,
  taskExecutionDevice,
  type TaskReadOptions,
  buildTaskResourceId,
  decideTaskExecutionBindingAttach,
  hasEndedTaskStatus,
  isRecurringTaskTrigger,
  parseTaskAuthBindingSnapshot,
  resolveTaskResource as expandTaskResource,
  sameTaskAuthBinding,
  TASK_EXECUTION_DEVICE_METADATA,
  type AttachTaskExecutionBindingInput,
  type AttachTaskExecutionBindingResult,
  type TaskExecutionBindingCertificate,
  type TaskExecutionBindingRefusal,
  type TaskExecutionBindingState,
  type TaskListOptions,
  type TaskRecordData,
  type TaskStore,
  type ScheduledTaskAdvanceInput,
  type ScheduledTaskClaimInput,
  type ScheduledTaskClaimOwner,
  type ScheduledTaskClaimResult,
} from '../tasks/store';
import {
  TASK_AUTH_CREDENTIAL_SERVICE,
  type TaskAuthBindingRepository,
  type TaskAuthBindingSnapshot,
} from '../tasks/TaskAuthBinding';
import type { AuthContext } from '../auth/AuthContext';
import { CALLER_POD_ACCESS_UNAVAILABLE } from '../ai-gateway/auth/CallerPodAccess';
import { podAccessError, type PodAccessFetchProvider, type PodAccessRequestContext } from '../ai-gateway/pod/OwnerPodAccess';
import { resolveOwnerPodBaseUrl, type PodBaseUrlResolver } from '../ai-gateway/pod/PodBaseUrlResolver';
import { isSolidAuth } from '../auth/AuthContext';
import { Provider } from '../../ai/schema/provider';
import { Model } from '../../ai/schema/model';
import { AIConfig } from '../../ai/schema/config';
import { defaultBaseUrlForProvider, defaultEmbeddingModelForProvider } from '../../ai/service/defaultEmbeddingProfile';
import {
  defaultAiCredentialSecretDecoder,
  providerTokenFromSecret,
  type AiCredentialSecretDecoder,
} from '../../ai/service/AiCredentialSecret';
import { Credential } from '../../credential/schema/tables';
import { ServiceType, CredentialStatus } from '../../credential/schema/types';
import {
  normalizeAIConfigModelId,
  normalizeAIConfigProviderId,
  normalizeAIConfigResourceId,
  threadRepository,
} from '@undefineds.co/models';
import {
  normalizeAgentUris,
  normalizeReconcilerOwner,
  reconcilerCoordinationMetadata,
  withReconcilerCoordinationMetadata,
  type ReconcilerOwner,
  type ServerGroupReconcilerService,
} from '../reconciler';
import { withProtocolMetadata, withoutProtocolProjectionKeys } from '../protocol-metadata';
import { selectReaderAiConfig, type ReaderAiConfig } from '../../document/ReaderAiConfig';

const schema = {
  approvalResource,
  sessionResource,
  evidenceResource,
  reportResource,
  chat: Chat,
  thread: Thread,
  message: Message,
  run: Run,
  runStep: RunStep,
  task: Task,
  provider: Provider,
  model: Model,
  aiConfig: AIConfig,
  credential: Credential,
};

export interface PodChatKitStoreOptions {
  /** Reaches a Pod as its owner over the Pod's standard interface. */
  podAccess?: PodAccessFetchProvider;
  /** Resolves an owned storage binding, independently of the WebID document location. */
  podBaseUrlResolver?: PodBaseUrlResolver;
  serverGroupReconcilerService?: ServerGroupReconcilerService;
  /**
   * Reads a Pod credential secret (AI Connections envelope, `plaintext-v1`
   * payload, or a legacy bare `apiKey`). Defaults to the plaintext decoder; the
   * container injects a vault-backed one so wrapped Cloud secrets resolve too.
   */
  credentialSecretDecoder?: AiCredentialSecretDecoder;
  /** Deployment whose credentials this runtime prefers when a Pod holds several. */
  deployment?: string;
  /** Optional non-blocking hook fired after a new pending Run Approval is persisted and bound. */
  onApprovalPending?: (event: {
    webId: string;
    runId: string;
    approvalIri: string;
    threadId?: string;
    approval: LocalPendingApproval;
  }) => void | Promise<void>;
  /**
   * Receives the terminal event of a placed one-shot device Run after its Task
   * is final. A rejection keeps the projection unconfirmed, so the device sends
   * it again: the receiver must be idempotent per Run.
   */
  onRunFinished?: RunFinishedCallback<StoreContext>;
}

type QueriedMessageRecord = {
  id: string;
  chat?: string | null;
  thread?: string | null;
  maker?: string | null;
  role?: string | null;
  content?: string | null;
  status?: string | null;
  createdAt?: string | Date | null;
  toolName?: string | null;
  toolCallId?: string | null;
  metadata?: JsonObjectSource;
  resource?: string | null;
};

const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const LEGACY_TURN_CLAIMS = 'xpodLegacyTurnClaims';

const RUN_PROJECTION_METADATA = 'xpodRunProjection';
const RUN_PENDING_DELIVERY_METADATA = 'xpodRunPendingDelivery';
const REFERENCE_METADATA_KEYS = new Set(['parentTaskId', 'parentThreadId']);
/** A completion nobody can handle must not hold back every later Run of the device. */
const RUN_FINISHED_RETRY_MS = 10 * 60_000;
const RUN_FINISHED_MIN_ATTEMPTS = 5;

interface RunProjectionMarker {
  version: number;
  digest: string;
  deviceId: string;
  attemptId: string;
  /** Immutable document selected by the accepted execution receipt. */
  specification?: string;
}

function validProjectionLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value;
}

function readRunProjectionMarker(value: string | undefined): RunProjectionMarker | undefined {
  if (value === undefined) return undefined;
  return validateRunProjectionMarker(JSON.parse(value));
}

// drizzle-solid can expose numeric columns as lexical strings after a Pod GET.
// Decode only canonical decimal terms here. Command inputs remain strictly numeric.
function specificationFromPod(row: Record<string, unknown>): RunSpecification | undefined {
  const revision = (value: unknown) =>
    typeof value === 'string' && /^[1-9]\d*$/u.test(value) ? Number(value) : value;
  return readRunSpecification({
    specification: row.specification, specEtag: row.specEtag, specRevision: revision(row.specRevision),
    acknowledgedSpecEtag: row.acknowledgedSpecEtag, acknowledgedSpecRevision: revision(row.acknowledgedSpecRevision),
  });
}

/** Decode the exact Run subject protected by this attempt's If-Match. */
function specificationInDocument(quads: Quad[], iri: string): RunSpecification | undefined {
  const literal = (key: 'specEtag' | 'acknowledgedSpecEtag' | 'specRevision' | 'acknowledgedSpecRevision') =>
    resourceLiteral(quads, iri, Run.columns[key].options.predicate!);
  return specificationFromPod({
    specification: readRunRelation(quads, iri, Run.columns.specification.options.predicate!),
    specEtag: literal('specEtag'), specRevision: literal('specRevision'),
    acknowledgedSpecEtag: literal('acknowledgedSpecEtag'), acknowledgedSpecRevision: literal('acknowledgedSpecRevision'),
  });
}

function readPendingRunDelivery(value: string | undefined): Pick<PendingLocalRunDispatch, 'requestId' | 'targetDeviceId'> | undefined {
  if (value === undefined) return undefined;
  const marker = JSON.parse(value);
  if (!marker || !validProjectionLabel(marker.requestId) || !validProjectionLabel(marker.targetDeviceId)) {
    throw new Error('Invalid pending Run delivery marker');
  }
  return { requestId: marker.requestId, targetDeviceId: marker.targetDeviceId };
}

function localRunShell(runId: string, seed: LocalRunProjectionSeed): RunRecordData {
  return {
    id: runId, status: 'queued', thread: seed.thread, workspace: seed.workspace, runner: seed.runner,
    task: seed.task, delivery: seed.delivery, trigger: seed.trigger, createdAt: seed.createdAt, updatedAt: seed.createdAt,
  };
}

function validateRunProjectionMarker(marker: unknown): RunProjectionMarker {
  if (!marker || typeof marker !== 'object') throw new Error('Invalid Run projection marker');
  const entry = marker as Partial<RunProjectionMarker>;
  if (typeof entry.version !== 'number' || !Number.isSafeInteger(entry.version) || entry.version < 0 ||
      typeof entry.digest !== 'string' || !/^[a-f0-9]{64}$/u.test(entry.digest) ||
      !validProjectionLabel(entry.deviceId) || !validProjectionLabel(entry.attemptId)) {
    throw new Error('Invalid Run projection marker');
  }
  if (entry.specification !== undefined && (typeof entry.specification !== 'string' || !entry.specification)) {
    throw new Error('Invalid Run specification binding');
  }
  return { version: entry.version, digest: entry.digest, deviceId: entry.deviceId, attemptId: entry.attemptId,
    ...(entry.specification !== undefined && { specification: entry.specification }) };
}

/** The verified owner/Pod/device and exact accepted Run attempt for approval delivery. */
export interface RunApprovalAttemptScope extends RunProjectionScope {
  attemptId: string;
}

interface RunApprovalDeliveryState {
  delivery: RunApprovalDeliveryMarker | undefined;
  /** Absolute Thread IRI of the Run document being patched. */
  runThread: string;
  runCreatedAt: string | undefined;
}

type AiCredentialCandidate = {
  id?: string | null;
  provider?: string | null;
  apiKey?: string | null;
  metadata?: JsonObjectSource;
  isDefault?: boolean | string | number | null;
  lastUsedAt?: string | Date | number | null;
  failCount?: number | null;
};

type AiConfigSelection = {
  providerId: string;
  baseUrl: string;
  proxyUrl?: string;
  defaultModel?: string;
  apiKey: string;
  credentialId: string;
  credentialIri?: string;
  embeddingModel?: string;
  embeddingModelVersion?: string;
};

type AiCredentialSparqlCandidate = AiCredentialCandidate & {
  credentialIri?: string | null;
  encryptedSecret?: string | null;
  secretPayload?: string | null;
  storageMode?: string | null;
  enabled?: boolean;
  providerId?: string | null;
  baseUrl?: string | null;
  proxyUrl?: string | null;
  defaultModel?: string | null;
};

type JsonObjectSource = string | Record<string, unknown> | null | undefined;

type ThreadMetadataSource = {
  id: string;
  parent?: string | null;
  chat?: string | null;
  title?: string | null;
  status?: string | null;
  workspace?: string | null;
  metadata?: JsonObjectSource;
  createdAt?: string | Date | null;
  updatedAt?: string | Date | null;
};

type ResolvedThreadRef = {
  threadId: string;
  commandKind: 'chat' | 'task';
  surfaceId: string;
  thread: string;
};

type CommandSurface = {
  commandKind: 'chat' | 'task';
  surfaceId: string;
};

type ThreadParentResolution = CommandSurface & {
  parent: string;
};

type RunRecordSource = {
  specification?: string | null;
  specEtag?: string | null;
  specRevision?: number | string | null;
  acknowledgedSpecEtag?: string | null;
  acknowledgedSpecRevision?: number | string | null;
  id: string;
  task?: string | null;
  delivery?: string | null;
  trigger?: string | null;
  input?: string | null;
  thread?: string | null;
  workspace?: string | null;
  status?: string | null;
  runner?: string | null;
  prompt?: string | null;
  externalRunId?: string | null;
  leaseOwner?: string | null;
  leaseExpiresAt?: string | Date | null;
  heartbeatAt?: string | Date | null;
  cancelRequestedAt?: string | Date | null;
  error?: string | null;
  metadata?: JsonObjectSource;
  createdAt?: string | Date | null;
  startedAt?: string | Date | null;
  completedAt?: string | Date | null;
  updatedAt?: string | Date | null;
};

type TaskRecordSource = {
  specification?: string | null;
  id: string;
  workKey?: string | null;
  workDigest?: string | null;
  title?: string | null;
  instruction?: string | null;
  assignedTo?: string | null;
  source?: string | null;
  dueAt?: string | Date | null;
  completedAt?: string | Date | null;
  notes?: string | null;
  priority?: string | null;
  prompt?: string | null;
  thread?: string | null;
  workspace?: string | null;
  runner?: string | null;
  status?: string | null;
  triggerKind?: string | null;
  cron?: string | null;
  intervalSeconds?: number | null;
  eventName?: string | null;
  nextRunAt?: string | Date | null;
  lastRunAt?: string | Date | null;
  metadata?: JsonObjectSource;
  createdAt?: string | Date | null;
  updatedAt?: string | Date | null;
};

type RunStepRecordSource = {
  id: string;
  runId?: string | null;
  run?: string | null;
  type?: string | null;
  stepType?: string | null;
  message?: string | null;
  data?: JsonObjectSource;
  payload?: JsonObjectSource;
  createdAt?: string | Date | null;
};

/** Why a terminal device Run did not finalize its placed one-shot Task. */
type PlacedTaskSkipReason =
  | 'task-missing' | 'not-one-shot' | 'ambiguous-task' | 'binding-mismatch' | 'status-conflict'
  | 'no-agent-role' | 'unknown-agent-role' | 'worker-without-parent' | 'run-mismatch' | 'schedule-unreadable';

/**
 * Pod-based ChatKit Store implementation
 *
 * 数据模型映射：
 * - ChatKit thread = Thread (sioc:Thread)
 * - ChatKit thread item = Message (meeting:Message)
 * - Thread 通过 sioc:has_parent 归属到 Chat 或 Task command surface。
 * - ChatKit/API 的 opaque 字段不进入 Pod 持久 metadata；内部存储路径从 parent/id 派生。
 */
export class PodChatKitStore implements ChatKitStore<StoreContext>, RunStore<StoreContext>, TaskStore<StoreContext>, TaskAuthBindingRepository<StoreContext> {
  private readonly logger = getLoggerFor(this);
  private readonly runFinishedFailures = new Map<string, { since: number; attempts: number }>();
  private readonly podAccess?: PodAccessFetchProvider;
  private readonly podBaseUrlResolver?: PodBaseUrlResolver;
  private readonly serverGroupReconcilerService?: ServerGroupReconcilerService;
  private readonly credentialSecretDecoder: AiCredentialSecretDecoder;
  private readonly deployment?: string;
  private readonly onApprovalPending?: PodChatKitStoreOptions['onApprovalPending'];
  private readonly onRunFinished?: PodChatKitStoreOptions['onRunFinished'];

  /** 默认 Chat 容器 ID */
  private static readonly DEFAULT_CHAT_ID = 'default';

  public constructor(options: PodChatKitStoreOptions) {
    this.podAccess = options.podAccess;
    this.podBaseUrlResolver = options.podBaseUrlResolver;
    this.credentialSecretDecoder = options.credentialSecretDecoder ?? defaultAiCredentialSecretDecoder;
    this.deployment = options.deployment;
    this.serverGroupReconcilerService = options.serverGroupReconcilerService;
    this.onApprovalPending = options.onApprovalPending;
    this.onRunFinished = options.onRunFinished;
  }

  /** Build a Pod-scoped context for trusted internal maintenance jobs. */
  public async createTrustedContext(input: { webId: string; podUrl: string; fetch: typeof fetch }): Promise<StoreContext> {
    const db: any = drizzle(
      { fetch: input.fetch, info: { webId: input.webId, isLoggedIn: true } } as any,
      { schema, podUrl: input.podUrl },
    );
    await db.init(
      Chat,
      Thread,
      Message,
      Run,
      RunStep,
      Task,
      AIConfig,
      Credential,
      approvalResource,
      sessionResource,
      evidenceResource,
      reportResource,
    );
    const context: StoreContext = {
      webId: input.webId,
      podUrl: input.podUrl,
      _cachedDb: db,
      _cachedFetch: input.fetch,
      _cachedWebId: input.webId,
      _cachedPodBaseUrl: input.podUrl,
    };
    return context;
  }

  // =========================================================================
  // Private Helpers
  // =========================================================================

  /**
   * 获取认证后的 drizzle 实例 (缓存到 context 中)
   *
   * The Pod holds the only copy of this data, so a caller without a usable Pod credential is
   * told why instead of being handed an empty result: a chat screen that answers "no threads"
   * for a Pod it could not open reports a state the user cannot act on.
   */
  private async getDb(context: StoreContext): Promise<any> {
    // Internal contexts may carry a database opened with an already verified explicit binding
    // (including Standalone). Never reuse that database after the context selects another root.
    const cachedDb = (context as any)._cachedDb;
    if (cachedDb) {
      const explicitRoot = this.readExplicitPodBaseUrl(context);
      const boundRoot = this.readPodUrlFromDatabase(cachedDb) ?? this.getCachedPodBaseUrl(context);
      if (explicitRoot && boundRoot && explicitRoot !== boundRoot) {
        throw new Error('Authoritative Pod storage binding changed on cached context');
      }
      // A cached database/fetch belongs to one credential binding. If the context now selects a
      // different caller key or task grant, the old connection must not be reused.
      const expectedAuth = (context as any)._cachedAuth as string | undefined;
      if (expectedAuth && expectedAuth !== this.podCredentialBinding(context)) {
        throw new Error('Authoritative Pod credential binding changed on cached context');
      }
      const auth = context.auth as AuthContext | undefined;
      if (auth?.type === 'solid' && (auth.requestedPodUrl || auth.authorizedPodUrl)) {
        const selectedRoot = await this.requireContextPodBaseUrl(context, auth);
        if (!boundRoot || selectedRoot !== boundRoot) {
          throw new Error('Authoritative Pod storage binding changed on cached context');
        }
      }
      this.logger.debug('Using cached db from context');
      return cachedDb;
    }

    // A single request fans out with Promise.all (for example `GET /api/tasks`); without an
    // in-flight guard each concurrent caller would resolve the same credential and open its own
    // Pod database. The promise is bound to this request's context and cleared once settled, so
    // it never outlives the request or crosses credentials.
    const inFlight = (context as any)._cachedDbPromise as Promise<any> | undefined;
    if (inFlight) {
      if ((context as any)._cachedDbPromiseAuth !== this.podCredentialBinding(context)) {
        throw new Error('Authoritative Pod credential binding changed while opening database');
      }
      return inFlight;
    }

    (context as any)._cachedDbPromiseAuth = this.podCredentialBinding(context);
    const opening = this.openDb(context);
    (context as any)._cachedDbPromise = opening;
    try {
      return await opening;
    } finally {
      if ((context as any)._cachedDbPromise === opening) {
        delete (context as any)._cachedDbPromise;
        delete (context as any)._cachedDbPromiseAuth;
      }
    }
  }

  private async openDb(context: StoreContext): Promise<any> {
    const auth = context.auth as AuthContext | undefined;

    if (!auth || !isSolidAuth(auth) || !auth.webId) {
      this.logger.warn('No valid solid auth in context, cannot access Pod');
      throw new Error(CALLER_POD_ACCESS_UNAVAILABLE);
    }

    const credentialBinding = this.podCredentialBinding(context);
    // A missing authoritative binding is a storage failure, but it must not decide the diagnosis
    // for a caller whose credential path is already unusable: resolve it here, then reject only
    // after Pod access has reported why no usable credential exists.
    const podBaseUrl = await this.resolveContextPodBaseUrl(context, auth);

    // One credential path for every caller: the owner's own Pod key, exchanged for a
    // token this process can prove, or the caller's reusable token. Unattended work carries a
    // task-layer grant, which is forwarded so the Pod fetch is bound to that exact grant.
    const taskCredential = (context as { taskCredential?: PodAccessRequestContext['taskCredential'] }).taskCredential;
    let podFetch: typeof fetch | undefined;
    try {
      podFetch = await this.podAccess?.getPodFetch(auth.webId, {
        auth,
        podBaseUrl,
        ...(taskCredential ? { taskCredential } : {}),
      });
    } catch (error) {
      this.logger.error(`Failed to obtain Pod access for ${auth.webId}: ${error}`);
      throw error;
    }
    if (!podFetch) {
      const reason = podAccessError(auth.webId, auth);
      this.logger.warn(`No usable Pod credential for ${auth.webId}: ${reason}`);
      throw new Error(reason);
    }

    if (!podBaseUrl) {
      throw new Error('Authoritative Pod storage binding unavailable');
    }

    if (credentialBinding !== this.podCredentialBinding(context)) {
      throw new Error('Authoritative Pod credential binding changed while opening database');
    }

    const db: any = drizzle(
      { fetch: podFetch, info: { webId: auth.webId, isLoggedIn: true } } as any,
      { schema, podUrl: podBaseUrl },
    );

    this.logger.info(`Initializing tables for Pod: ${auth.webId}`);
    try {
      await db.init(
        Chat,
        Thread,
        Message,
        Run,
        RunStep,
        Task,
        AIConfig,
        Credential,
        approvalResource,
        sessionResource,
        evidenceResource,
        reportResource,
      );
      this.logger.info('Tables initialized successfully');
    } catch (initError) {
      this.logger.error(`Failed to init tables: ${initError}`);
    }

    if (credentialBinding !== this.podCredentialBinding(context)) {
      throw new Error('Authoritative Pod credential binding changed while opening database');
    }
    (context as any)._cachedDb = db;
    (context as any)._cachedFetch = podFetch;
    (context as any)._cachedWebId = auth.webId;
    (context as any)._cachedAuth = credentialBinding;
    this.ensurePodBaseUrlCache(context, db);
    return db;
  }

  /**
   * Resolve the request's authoritative Pod root, or `undefined` when this deployment has no
   * binding resolver to consult. Reporting a missing binding is left to the caller so the
   * credential path can be classified first.
   */
  private async resolveContextPodBaseUrl(
    context: StoreContext,
    auth: Extract<AuthContext, { type: 'solid' }>,
  ): Promise<string | undefined> {
    const explicitRoot = this.readExplicitPodBaseUrl(context);
    // Explicit internal contexts already carry a verified binding. A request selection or
    // capability must still intersect that binding through the shared ownership resolver.
    if (explicitRoot && !auth.requestedPodUrl && !auth.authorizedPodUrl) return explicitRoot;
    if (!this.podBaseUrlResolver) return undefined;
    const selectedRoot = this.normalizePodBaseUrl(await resolveOwnerPodBaseUrl(auth.webId, this.podBaseUrlResolver, auth))!;
    if (explicitRoot && selectedRoot !== explicitRoot) {
      throw new Error('Authoritative Pod storage binding conflicts with request');
    }
    return selectedRoot;
  }

  private async requireContextPodBaseUrl(
    context: StoreContext,
    auth: Extract<AuthContext, { type: 'solid' }>,
  ): Promise<string> {
    const root = await this.resolveContextPodBaseUrl(context, auth);
    if (!root) {
      throw new Error('Authoritative Pod storage binding unavailable');
    }
    return root;
  }

  /** Stable identity of the credential binding behind a cached database, without secrets. */
  private podCredentialBinding(context: StoreContext): string {
    const auth = context.auth as AuthContext | undefined;
    const task = (context as { taskCredential?: PodAccessRequestContext['taskCredential'] }).taskCredential;
    return JSON.stringify({
      webId: auth && isSolidAuth(auth) ? auth.webId : null,
      clientId: auth && isSolidAuth(auth) ? auth.clientId ?? null : null,
      requestedPodUrl: auth && isSolidAuth(auth) ? auth.requestedPodUrl ?? null : null,
      authorizedPodUrl: auth && isSolidAuth(auth) ? auth.authorizedPodUrl ?? null : null,
      taskCredential: task
        ? { ref: task.credentialRef ?? null, version: task.version ?? null, ownerGrant: task.ownerGrant ?? null }
        : null,
    });
  }

  /**
   * 从 context 获取 webId
   */
  private getWebId(context: StoreContext): string | undefined {
    const auth = context.auth as AuthContext | undefined;
    if (auth && isSolidAuth(auth)) {
      return auth.webId;
    }
    return undefined;
  }

  private normalizePodBaseUrl(value: unknown): string | undefined {
    if (typeof value !== 'string') {
      return undefined;
    }

    const trimmed = value.trim();
    if (!trimmed) {
      return undefined;
    }

    return trimmed.replace(/\/+$/, '');
  }

  private readPodUrlFromRuntimeSource(source: unknown): string | undefined {
    if (!source || typeof source !== 'object') {
      return undefined;
    }

    const record = source as Record<string, unknown>;
    const getPodUrl = record.getPodUrl;
    if (typeof getPodUrl === 'function') {
      try {
        const value = getPodUrl.call(source);
        const normalized = this.normalizePodBaseUrl(value);
        if (normalized) {
          return normalized;
        }
      } catch {
        // Ignore and continue with direct properties.
      }
    }

    for (const key of ['podUrl', 'podBaseUrl', 'storageUrl', 'storageProviderUrl']) {
      const normalized = this.normalizePodBaseUrl(record[key]);
      if (normalized) {
        return normalized;
      }
    }

    const runtime = record.runtime;
    if (runtime && runtime !== source) {
      return this.readPodUrlFromRuntimeSource(runtime);
    }

    return undefined;
  }

  // Only read databases from trusted internal contexts or openDb, which supplies an owned
  // explicit podUrl before construction. An unconnected WebID-derived SDK root is not authority.
  private readPodUrlFromDatabase(db: unknown): string | undefined {
    if (!db || typeof db !== 'object') {
      return undefined;
    }

    const record = db as Record<string, unknown>;
    const getDialect = record.getDialect;
    if (typeof getDialect === 'function') {
      try {
        const value = this.readPodUrlFromRuntimeSource(getDialect.call(db));
        if (value) {
          return value;
        }
      } catch {
        // Ignore and continue with session.
      }
    }

    const getSession = record.getSession;
    if (typeof getSession === 'function') {
      try {
        const value = this.readPodUrlFromRuntimeSource(getSession.call(db));
        if (value) {
          return value;
        }
      } catch {
        // Ignore and continue with direct session property.
      }
    }

    return this.readPodUrlFromRuntimeSource(record.session);
  }

  /** The owner this validated database was opened for. */
  private readWebIdFromDatabase(db: unknown): string | undefined {
    const getDialect = (db as { getDialect?: () => { getWebId?: () => unknown } } | undefined)?.getDialect;
    if (typeof getDialect !== 'function') {
      return undefined;
    }
    try {
      const webId = getDialect.call(db)?.getWebId?.();
      return typeof webId === 'string' && webId.length > 0 ? webId : undefined;
    } catch {
      return undefined;
    }
  }

  private readExplicitPodBaseUrl(context: StoreContext): string | undefined {
    const record = context as Record<string, unknown>;
    for (const key of ['podBaseUrl', 'podUrl', 'storageUrl', 'storageProviderUrl']) {
      const normalized = this.normalizePodBaseUrl(record[key]);
      if (normalized) {
        return normalized;
      }
    }
    return undefined;
  }

  private ensurePodBaseUrlCache(
    context: StoreContext,
    db?: unknown,
  ): string | undefined {
    const authoritativePodBaseUrl = this.readExplicitPodBaseUrl(context)
      ?? this.readPodUrlFromDatabase(db ?? (context as any)._cachedDb);
    if (authoritativePodBaseUrl) {
      (context as any)._cachedPodBaseUrl = authoritativePodBaseUrl;
      return authoritativePodBaseUrl;
    }

    const cached = this.getCachedPodBaseUrl(context);
    if (cached) {
      return cached;
    }

    return undefined;
  }

  /**
   * 将 ThreadStatus 对象转为字符串
   */
  private statusToString(status: ThreadStatus): string {
    return status.type;
  }

  /**
   * 将字符串转为 ThreadStatus 对象
   */
  private stringToStatus(status: string | null | undefined): ThreadStatus {
    switch (status) {
      case 'locked':
        return { type: 'locked' };
      case 'closed':
        return { type: 'closed' };
      default:
        return { type: 'active' };
    }
  }

  private readMetadataString(
    metadata: Record<string, unknown> | undefined,
    key: string,
  ): string | undefined {
    const value = metadata?.[key];
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  }

  private isBaseRelativeChatResourceId(value: string | null | undefined): boolean {
    return typeof value === 'string'
      && !/^https?:\/\//.test(value)
      && !value.startsWith('/')
      && /^[^/]+\/index\.ttl#this$/.test(value);
  }

  private buildChatResourceId(chatId: string): string {
    if (this.isBaseRelativeChatResourceId(chatId)) {
      return chatId;
    }
    return `${chatId.replace(/^#/, '')}/index.ttl#this`;
  }

  private buildMessageParentResourceId(surface: CommandSurface): string {
    if (surface.commandKind === 'task') {
      return `task/index.ttl#${surface.surfaceId}`;
    }
    return `chat/${surface.surfaceId}/index.ttl#this`;
  }

  private chatSurfaceIdFromResourceId(chatId: string | null | undefined): string | undefined {
    if (!chatId) {
      return undefined;
    }
    const match = chatId.match(/^([^/]+)\/index\.ttl#this$/);
    return match ? decodeURIComponent(match[1]) : undefined;
  }

  private chatSurfaceIdFromResource(chat: string | null | undefined): string | undefined {
    if (!chat) {
      return undefined;
    }
    try {
      const url = new URL(chat);
      const match = url.pathname.match(/\/\.data\/chat\/([^/]+)\/index\.ttl$/);
      if (match && url.hash === '#this') {
        return decodeURIComponent(match[1]);
      }
    } catch {
      // Fall through to base-relative parsing.
    }
    return this.chatSurfaceIdFromResourceId(chat);
  }

  private commandSurfaceFromResourceRef(resource: string | null | undefined): {
    commandKind: 'chat' | 'task';
    surfaceId: string;
  } | undefined {
    if (!resource) {
      return undefined;
    }

    const parseRef = (ref: string, hash?: string): CommandSurface | undefined => {
      const normalizedHash = hash?.startsWith('#') ? hash.slice(1) : hash;
      const trimmed = ref.replace(/^\/+/, '');
      const dataIndex = trimmed.indexOf('.data/');
      const dataRef = dataIndex >= 0 ? trimmed.slice(dataIndex + '.data/'.length) : trimmed;
      const [pathPart, fragmentPart] = dataRef.split('#', 2);
      const fragment = decodeURIComponent(normalizedHash || fragmentPart || '');

      let match = pathPart.match(/^chat\/([^/]+)\/index\.ttl$/);
      if (match && (!fragment || fragment === 'this')) {
        return {
          commandKind: 'chat',
          surfaceId: decodeURIComponent(match[1]),
        };
      }

      match = pathPart.match(/^task\/index\.ttl$/);
      if (match && fragment) {
        return {
          commandKind: 'task',
          surfaceId: fragment,
        };
      }

      match = pathPart.match(/^(chat|task)\/([^/]+)(?:\/|$)/);
      if (match) {
        return {
          commandKind: match[1] === 'task' ? 'task' : 'chat',
          surfaceId: decodeURIComponent(match[2]),
        };
      }

      return undefined;
    };

    try {
      const url = new URL(resource);
      return parseRef(url.pathname, url.hash);
    } catch {
      return parseRef(resource);
    }
  }

  private resolveTaskParentResource(
    taskRef: string,
    context: StoreContext,
  ): string {
    if (/^https?:\/\//.test(taskRef)) {
      return taskRef;
    }
    if (taskRef.startsWith('task/')) {
      return this.resolveDataResource(taskRef, context);
    }
    const podBaseUrl = this.ensurePodBaseUrlCache(context);
    if (!podBaseUrl) {
      throw new Error(`Cannot resolve Pod base URL for task parent: ${taskRef}`);
    }
    return expandTaskResource(podBaseUrl, buildTaskResourceId(taskRef));
  }

  private resolveExplicitThreadParentResource(
    parentRef: string,
    commandKind: 'chat' | 'task',
    context: StoreContext,
  ): string {
    if (/^https?:\/\//.test(parentRef)) {
      return parentRef;
    }
    if (parentRef.startsWith('chat/') || parentRef.startsWith('task/')) {
      return this.resolveDataResource(parentRef, context);
    }
    if (commandKind === 'task') {
      return this.resolveTaskParentResource(parentRef, context);
    }
    return this.resolveDataResource(`chat/${parentRef}/index.ttl#this`, context);
  }

  private resolveThreadParent(
    thread: ThreadMetadata,
    context: StoreContext,
  ): ThreadParentResolution {
    const metadata = thread.metadata;
    const explicitParent = thread.parent ?? this.readMetadataString(metadata, 'parent');
    const taskRef = this.readMetadataString(metadata, 'task') ?? this.readMetadataString(metadata, 'taskId');

    if (explicitParent) {
      const derived = getThreadParent({ id: thread.id, parent: explicitParent });
      const requestedCommandKind = derived?.kind ?? (taskRef ? 'task' : 'chat');
      const parent = this.resolveExplicitThreadParentResource(explicitParent, requestedCommandKind, context);
      const surface = this.commandSurfaceFromResourceRef(parent) ?? (derived
        ? { commandKind: derived.kind, surfaceId: derived.key }
        : undefined);
      if (surface) {
        return { ...surface, parent };
      }
      return {
        commandKind: requestedCommandKind,
        surfaceId: PodChatKitStore.DEFAULT_CHAT_ID,
        parent,
      };
    }

    if (taskRef) {
      const parent = this.resolveTaskParentResource(taskRef, context);
      const surface = this.commandSurfaceFromResourceRef(parent);
      return {
        commandKind: 'task',
        surfaceId: surface?.surfaceId ?? extractResourceLocalId(taskRef),
        parent,
      };
    }

    const derived = getThreadParent(thread);
    if (derived) {
      const parent = this.resolveExplicitThreadParentResource(derived.parent, derived.kind, context);
      const surface = this.commandSurfaceFromResourceRef(parent);
      return {
        commandKind: surface?.commandKind ?? derived.kind,
        surfaceId: surface?.surfaceId ?? derived.key,
        parent,
      };
    }

    const parent = this.resolveDataResource(`chat/${PodChatKitStore.DEFAULT_CHAT_ID}/index.ttl#this`, context);
    return {
      commandKind: 'chat',
      surfaceId: PodChatKitStore.DEFAULT_CHAT_ID,
      parent,
    };
  }

  private threadStoredMetadata(
    metadata: Record<string, unknown> | undefined,
  ): Record<string, unknown> | undefined {
    if (!metadata) {
      return undefined;
    }
    const stored = { ...metadata };
    delete stored.parent;
    delete stored.chat_id;
    delete stored.commandKind;
    delete stored.surface_id;
    delete stored.conversationKind;
    delete stored[LEGACY_TURN_CLAIMS];
    return Object.keys(stored).length > 0 ? stored : undefined;
  }

  private mentionsFromUserMessageContent(content: UserMessageItem['content']): string[] {
    return normalizeAgentUris(
      content
        .filter((entry): entry is { type: 'input_tag'; tag: string; label?: string } => entry.type === 'input_tag')
        .map((entry) => entry.tag),
    );
  }

  /**
   * 确保 Chat 容器存在，如果不存在则创建
   */
  private async ensureChat(chatId: string, context: StoreContext): Promise<void> {
    const db = await this.getDb(context);
    const webId = this.getWebId(context);
    const chatResourceId = this.buildChatResourceId(chatId);
    const surfaceId = this.chatSurfaceIdFromResourceId(chatResourceId) ?? chatId;

    // 检查是否存在
    const existing = await db.findById(Chat, chatResourceId);

    if (!existing) {
      // 创建 Chat 容器
      const now = new Date().toISOString();
      await db.insert(Chat).values({
        id: chatResourceId,
        title: surfaceId === PodChatKitStore.DEFAULT_CHAT_ID ? 'Default Chat' : surfaceId,
        author: webId || null,
        status: 'active',
        metadata: reconcilerCoordinationMetadata('client'),
        createdAt: now,
        updatedAt: now,
      });
      this.logger.info(`Created Chat container: ${surfaceId}`);
    }
  }

  /**
   * 将 ThreadRecord 转为 ThreadMetadata。
   * Pod 中以 thread.parent 作为权威归属关系，metadata 只返回业务扩展字段。
   */
  private threadRecordToMetadata(record: ThreadMetadataSource): ThreadMetadata {
    const extra = this.threadStoredMetadata(this.parseJsonObject(record.metadata));
    const parent = record.parent
      ?? getThreadParent({ id: record.id })?.parent
      ?? (this.chatSurfaceIdFromResource(record.chat)
        ? `chat/${this.chatSurfaceIdFromResource(record.chat)}/index.ttl#this`
        : undefined);
    const reconcilerOwner = normalizeReconcilerOwner(extra?.reconcilerOwner, 'client');
    const coordination = reconcilerCoordinationMetadata(reconcilerOwner);

    return {
      id: record.id,
      parent,
      title: record.title || undefined,
      status: this.stringToStatus(record.status),
      workspace: record.workspace || undefined,
      ...coordination,
      created_at: record.createdAt ? Math.floor(new Date(record.createdAt).getTime() / 1000) : nowTimestamp(),
      updated_at: record.updatedAt ? Math.floor(new Date(record.updatedAt).getTime() / 1000) : nowTimestamp(),
      metadata: extra,
    };
  }

  private timestampToIso(timestamp: number | undefined): string | null {
    return typeof timestamp === 'number' ? new Date(timestamp * 1000).toISOString() : null;
  }

  private isoToTimestamp(value: string | Date | null | undefined): number | undefined {
    if (!value) {
      return undefined;
    }
    const date = value instanceof Date ? value : new Date(value);
    const time = date.getTime();
    return Number.isNaN(time) ? undefined : Math.floor(time / 1000);
  }

  private parseJsonObject(value: JsonObjectSource): Record<string, unknown> | undefined {
    if (!value) {
      return undefined;
    }
    if (typeof value === 'object' && !Array.isArray(value)) {
      return value;
    }
    if (typeof value !== 'string') {
      return undefined;
    }
    try {
      const parsed = JSON.parse(value) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : undefined;
    } catch {
      return undefined;
    }
  }

  private jsonObjectOrNull(value: Record<string, unknown> | undefined): Record<string, unknown> | null {
    return value && Object.keys(value).length > 0 ? value : null;
  }

  private getXpodMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
    const value = metadata?.xpod;
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined;
  }

  private withXpodMetadata(
    metadata: Record<string, unknown> | undefined,
    xpod: Record<string, unknown>,
  ): Record<string, unknown> {
    return {
      ...(metadata ?? {}),
      xpod: {
        ...(this.getXpodMetadata(metadata) ?? {}),
        ...xpod,
      },
    };
  }

  private withoutXpodMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
    if (!metadata) {
      return undefined;
    }
    const result = { ...metadata };
    delete result.xpod;
    return Object.keys(result).length > 0 ? result : undefined;
  }

  private withTaskAuthBindingMetadata(
    metadata: Record<string, unknown> | undefined,
    authBinding: TaskAuthBindingSnapshot | undefined,
  ): Record<string, unknown> | undefined {
    if (!authBinding) {
      return metadata;
    }
    return {
      ...(metadata ?? {}),
      authBinding,
    };
  }

  private isBaseRelativeDataResourceId(value: string | null | undefined): value is string {
    return typeof value === 'string'
      && !/^https?:\/\//.test(value)
      && !value.startsWith('/')
      && value.includes('#')
      && !value.startsWith('#');
  }

  private isResourceLikeId(value: string | null | undefined): value is string {
    return typeof value === 'string'
      && !/^https?:\/\//.test(value)
      && !value.startsWith('/')
      && !value.startsWith('#')
      && (value.includes('/') || /\.ttl(?:#|$)/i.test(value) || value.includes('#'));
  }

  private isThreadResourceId(value: string | null | undefined): value is string {
    return typeof value === 'string'
      && /^(chat|task)\/[^/]+\/index\.ttl#[^#/]+$/.test(value);
  }

  private isMessageResourceId(value: string | null | undefined): value is string {
    return typeof value === 'string'
      && /^(chat|task)\/[^/]+\/\d{4}\/\d{2}\/\d{2}\/messages\.ttl#[^#/]+$/.test(value);
  }

  private buildThreadResourceId(input: {
    id: string;
    commandKind: 'chat' | 'task';
    surfaceId: string;
  }): string {
    void input.commandKind;
    void input.surfaceId;
    if (!this.isThreadResourceId(input.id)) {
      throw new Error(`Thread id must be a complete Thread resource id: ${input.id}`);
    }
    return input.id;
  }

  private generateThreadResourceId(input: {
    key: string;
    commandKind: 'chat' | 'task';
    surfaceId: string;
  }): string {
    if (isBaseRelativeResourceId(input.key)) {
      throw new Error(`Thread id generator requires a local key, got resource id: ${input.key}`);
    }
    if (this.isResourceLikeId(input.key)) {
      throw new Error(`Thread id generator requires a local key: ${input.key}`);
    }
    return `${input.commandKind}/${input.surfaceId}/index.ttl#${extractResourceLocalId(input.key)}`;
  }

  private buildMessageResourceId(input: {
    id: string;
    commandKind: 'chat' | 'task';
    surfaceId: string;
    createdAt?: number;
  }): string {
    void input.commandKind;
    void input.surfaceId;
    void input.createdAt;
    if (!this.isMessageResourceId(input.id)) {
      throw new Error(`Message id must be a complete Message resource id: ${input.id}`);
    }
    return input.id;
  }

  private generateMessageResourceId(input: {
    key: string;
    commandKind: 'chat' | 'task';
    surfaceId: string;
    createdAt?: number;
  }): string {
    if (isBaseRelativeResourceId(input.key)) {
      throw new Error(`Message id generator requires a local key, got resource id: ${input.key}`);
    }
    if (this.isResourceLikeId(input.key)) {
      throw new Error(`Message id generator requires a local key: ${input.key}`);
    }
    const { yyyy, MM, dd } = this.datePathFromTimestamp(input.createdAt);
    return `${input.commandKind}/${input.surfaceId}/${yyyy}/${MM}/${dd}/messages.ttl#${extractResourceLocalId(input.key)}`;
  }

  private resolveDataResource(resourceId: string, context: StoreContext): string {
    if (/^https?:\/\//.test(resourceId)) {
      return resourceId;
    }
    const podBaseUrl = this.ensurePodBaseUrlCache(context);
    if (!podBaseUrl) {
      throw new Error(`Cannot resolve Pod base URL for resource id: ${resourceId}`);
    }
    return expandDataResource(podBaseUrl, resourceId);
  }

  private baseRelativeIdFromResource(resource: string, context: StoreContext): string {
    const podBaseUrl = this.ensurePodBaseUrlCache(context);
    if (podBaseUrl) {
      const dataPrefix = `${podBaseUrl.replace(/\/$/, '')}/.data/`;
      if (resource.startsWith(dataPrefix)) {
        return resource.slice(dataPrefix.length);
      }
    }
    const marker = '/.data/';
    const markerIndex = resource.indexOf(marker);
    if (markerIndex >= 0) {
      return resource.slice(markerIndex + marker.length);
    }
    return resource;
  }

  /**
   * Report a relation stored in this Pod as the same opaque resource id business code uses.
   * The ORM's own `parsePodResourceRef` extracts it relative to the relation's resource base
   * (`/.data/task/`, `/.data/`, ...). Only collapse the reference when that ID resolves
   * back to the exact original IRI through this context's verified database binding.
   */
  private toResourceRelation(resource: Pick<typeof Thread, 'buildIriForDatabase'>, value: string | null | undefined, context: StoreContext): string | undefined {
    if (!value) {
      return undefined;
    }
    if (!/^https?:\/\//.test(value)) {
      return value;
    }
    const id = parsePodResourceRef(resource as never, value)?.resourceId;
    const db = context._cachedDb;
    return id && this.readPodUrlFromDatabase(db) && resource.buildIriForDatabase(db, id) === value ? id : value;
  }

  private baseRelativeIdFromPodPath(resource: string, context: StoreContext, podPath: string): string {
    const normalizedPath = podPath.replace(/^\/+|\/+$/g, '');
    const podBaseUrl = this.ensurePodBaseUrlCache(context);

    if (podBaseUrl) {
      const prefix = `${podBaseUrl.replace(/\/$/, '')}/${normalizedPath}/`;
      if (resource.startsWith(prefix)) {
        return resource.slice(prefix.length);
      }
    }

    const marker = `/${normalizedPath}/`;
    const markerIndex = resource.indexOf(marker);
    if (markerIndex >= 0) {
      return resource.slice(markerIndex + marker.length);
    }
    return resource;
  }

  private runRecordToData(record: RunRecordSource, context: StoreContext): RunRecordData {
    const metadata = this.parseJsonObject(record.metadata);
    const acceptedMarker = metadata?.[RUN_PROJECTION_METADATA];
    const accepted = acceptedMarker === undefined ? undefined : validateRunProjectionMarker(acceptedMarker);
    const pending = metadata?.[RUN_PENDING_DELIVERY_METADATA];
    const deliveryState = accepted ? 'accepted'
      : pending !== undefined && readPendingRunDelivery(JSON.stringify(pending)) ? 'pending' : undefined;
    return {
      id: record.id || '',
      task: this.toResourceRelation(Task, record.task, context),
      delivery: this.toResourceRelation(deliveryResource, record.delivery, context),
      trigger: record.trigger || undefined,
      input: record.input || undefined,
      thread: this.toResourceRelation(Thread, record.thread, context) ?? '',
      workspace: record.workspace || '',
      status: (record.status || 'queued') as RunRecordData['status'],
      deliveryState,
      executionDeviceId: accepted?.deviceId,
      executionAttemptId: accepted?.attemptId,
      ...specificationFromPod(record),
      runner: record.runner || '',
      prompt: record.prompt || undefined,
      externalRunId: record.externalRunId || undefined,
      leaseOwner: record.leaseOwner || undefined,
      leaseExpiresAt: this.isoToTimestamp(record.leaseExpiresAt),
      heartbeatAt: this.isoToTimestamp(record.heartbeatAt),
      cancelRequestedAt: this.isoToTimestamp(record.cancelRequestedAt),
      error: record.error || undefined,
      metadata,
      createdAt: this.isoToTimestamp(record.createdAt) ?? nowTimestamp(),
      startedAt: this.isoToTimestamp(record.startedAt),
      completedAt: this.isoToTimestamp(record.completedAt),
      updatedAt: this.isoToTimestamp(record.updatedAt) ?? nowTimestamp(),
    };
  }

  private runStepRecordToData(record: RunStepRecordSource, context: StoreContext): RunStepRecordData {
    const payload = this.parseJsonObject(record.payload) ?? this.parseJsonObject(record.data);
    const run = this.toResourceRelation(Run, record.run, context);
    return {
      id: record.id || '',
      runId: record.runId || run || '',
      run: run || '',
      type: record.type || record.stepType || 'runtime.event',
      message: record.message || undefined,
      data: this.withoutXpodMetadata(payload),
      createdAt: this.isoToTimestamp(record.createdAt) ?? nowTimestamp(),
    };
  }

  private taskRecordToData(record: TaskRecordSource, context: StoreContext): TaskRecordData {
    const metadata = this.parseJsonObject(record.metadata);
    const xpod = this.getXpodMetadata(metadata);
    return {
      id: record.id || '',
      workKey: record.workKey ?? undefined,
      workDigest: record.workDigest ?? undefined,
      title: record.title || undefined,
      prompt: record.instruction || record.prompt || '',
      specification: record.specification || undefined,
      // Legacy scheduled tasks predate assignedTo; their binding identifies the default agent.
      assignedTo: record.assignedTo || (parseTaskAuthBindingSnapshot(metadata?.authBinding) ? DEFAULT_TASK_AGENT.iri : undefined),
      source: record.source || undefined,
      dueAt: this.isoToTimestamp(record.dueAt),
      completedAt: this.isoToTimestamp(record.completedAt),
      notes: record.notes || undefined,
      priority: record.priority || undefined,
      thread: this.toResourceRelation(Thread, record.thread, context) ?? '',
      workspace: record.workspace || '',
      runner: record.runner || (typeof xpod?.runner === 'string' ? xpod.runner : ''),
      status: (record.status || 'active') as TaskRecordData['status'],
      triggerKind: (record.triggerKind || xpod?.triggerKind || 'once') as TaskRecordData['triggerKind'],
      cron: record.cron || (typeof xpod?.cron === 'string' ? xpod.cron : undefined),
      intervalSeconds: typeof record.intervalSeconds === 'number'
        ? record.intervalSeconds
        : (typeof xpod?.intervalSeconds === 'number' ? xpod.intervalSeconds : undefined),
      eventName: record.eventName || (typeof xpod?.eventName === 'string' ? xpod.eventName : undefined),
      nextRunAt: this.isoToTimestamp(record.nextRunAt) ?? (typeof xpod?.nextRunAt === 'number' ? xpod.nextRunAt : undefined),
      lastRunAt: this.isoToTimestamp(record.lastRunAt) ?? (typeof xpod?.lastRunAt === 'number' ? xpod.lastRunAt : undefined),
      authBinding: parseTaskAuthBindingSnapshot(metadata?.authBinding),
      metadata,
      createdAt: this.isoToTimestamp(record.createdAt) ?? nowTimestamp(),
      updatedAt: this.isoToTimestamp(record.updatedAt) ?? nowTimestamp(),
    };
  }

  /**
   * 将 MessageRecord 转为 ThreadItem
   * thread_id 返回 Message 所属的 Thread ID
   */
  private messageRecordToItem(record: QueriedMessageRecord, threadId: string): ThreadItem {
    const createdAt = record.createdAt ? Math.floor(new Date(record.createdAt).getTime() / 1000) : nowTimestamp();

    if (record.role === MessageRole.USER) {
      return {
        id: record.id,
        thread_id: threadId,
        type: 'user_message',
        content: [{ type: 'input_text', text: record.content || '' }],
        created_at: createdAt,
      } as UserMessageItem;
    }

    if (record.role === MessageRole.SYSTEM && record.toolName) {
      const metadata = this.parseJsonObject(record.metadata) ?? {};
      return {
        id: record.id,
        thread_id: threadId,
        type: 'client_tool_call',
        name: record.toolName,
        arguments: typeof metadata.arguments === 'string' ? metadata.arguments : '',
        call_id: record.toolCallId || '',
        status: (record.status === 'completed' ? 'completed' : 'pending') as ClientToolCallItem['status'],
        output: typeof metadata.output === 'string' ? metadata.output : undefined,
        metadata,
        created_at: createdAt,
      } as ClientToolCallItem;
    }

    {
      return {
        id: record.id,
        thread_id: threadId,
        type: 'assistant_message',
        content: [{ type: 'output_text', text: record.content || '' }],
        status: (record.status as 'in_progress' | 'completed' | 'incomplete') || 'completed',
        created_at: createdAt,
      } as AssistantMessageItem;
    }
  }

  private isAbsoluteHttpResource(value: string): boolean {
    try {
      const url = new URL(value);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  }

  private parseThreadResource(thread: string): ResolvedThreadRef | null {
    try {
      const url = new URL(thread);
      const match = url.pathname.match(/\/\.data\/(chat|task)\/([^/]+)\/index\.ttl$/);
      const localThreadId = url.hash.startsWith('#') ? decodeURIComponent(url.hash.slice(1)) : '';
      if (!match || !localThreadId) {
        return null;
      }
      const commandKind = match[1] === 'task' ? 'task' : 'chat';
      const surfaceId = decodeURIComponent(match[2]);
      return {
        threadId: `${commandKind}/${surfaceId}/index.ttl#${localThreadId}`,
        commandKind,
        surfaceId,
        thread: url.toString(),
      };
    } catch {
      return null;
    }
  }

  private normalizeThreadCacheKey(thread: ThreadRef): string {
    return getThreadIdFromRef(thread);
  }

  private parseThreadResourceId(threadId: string): Omit<ResolvedThreadRef, 'thread'> | null {
    const match = threadId.match(/^(chat|task)\/([^/]+)\/index\.ttl#(.+)$/);
    if (!match) {
      return null;
    }
    const commandKind = match[1] === 'task' ? 'task' : 'chat';
    const surfaceId = decodeURIComponent(match[2]);
    return {
      threadId,
      commandKind,
      surfaceId,
    };
  }

  private async resolveThreadRef(
    thread: ThreadRef,
    context: StoreContext,
  ): Promise<ResolvedThreadRef> {
    const threadRef = thread.thread_id;
    if (this.isAbsoluteHttpResource(threadRef)) {
      const parsed = this.parseThreadResource(threadRef);
      if (!parsed) {
        throw new Error(`Invalid thread resource: ${threadRef}`);
      }
      this.cacheThreadSurfaceId(context, parsed.threadId, parsed.surfaceId);
      return parsed;
    }

    const parsedResourceId = this.parseThreadResourceId(threadRef);
    if (parsedResourceId) {
      const threadResource = this.resolveDataResource(parsedResourceId.threadId, context);
      this.cacheThreadSurfaceId(context, parsedResourceId.threadId, parsedResourceId.surfaceId);
      return {
        ...parsedResourceId,
        thread: threadResource,
      };
    }

    throw new Error(`complete thread resource id is required, got "${threadRef}"`);
  }

  /**
   * 缓存 Thread -> surfaceId 映射
   */
  private cacheThreadSurfaceId(context: StoreContext, threadId: string, surfaceId: string): void {
    if (!(context as any)._threadSurfaceIdCache) {
      (context as any)._threadSurfaceIdCache = new Map<string, string>();
    }
    (context as any)._threadSurfaceIdCache.set(threadId, surfaceId);
  }

  /**
   * 缓存完整的 Thread metadata
   */
  private cacheThreadMetadata(context: StoreContext, thread: ThreadMetadata): void {
    if (!(context as any)._threadMetadataCache) {
      (context as any)._threadMetadataCache = new Map<string, ThreadMetadata>();
    }
    (context as any)._threadMetadataCache.set(thread.id, thread);
  }

  /**
   * 从缓存获取 Thread metadata
   */
  private getCachedThreadMetadata(context: StoreContext, threadId: string): ThreadMetadata | undefined {
    const cache = (context as any)._threadMetadataCache as Map<string, ThreadMetadata> | undefined;
    return cache?.get(threadId);
  }

  private getCachedThreadMetadataList(context: StoreContext): ThreadMetadata[] {
    const cache = (context as any)._threadMetadataCache as Map<string, ThreadMetadata> | undefined;
    return cache ? Array.from(cache.values()) : [];
  }

  private getCachedFetch(context: StoreContext): typeof fetch | undefined {
    return (context as any)._cachedFetch as typeof fetch | undefined;
  }

  private getCachedPodBaseUrl(context: StoreContext): string | undefined {
    const cachedPodBaseUrl = (context as any)._cachedPodBaseUrl as string | undefined;
    if (cachedPodBaseUrl) {
      return cachedPodBaseUrl.replace(/\/$/, '');
    }
    return undefined;
  }

  private parseSparqlBindingValue(binding: Record<string, { value?: string }> | undefined, key: string): string | null {
    return binding?.[key]?.value ?? null;
  }

  private async selectMessagesForThread(
    thread: ThreadRef,
    context: StoreContext,
  ): Promise<QueriedMessageRecord[]> {
    const db = await this.getDb(context);
    const resolvedThread = await this.resolveThreadRef(thread, context);

    const records = await db.select()
      .from(Message)
      .where(eq(Message.thread, resolvedThread.thread))
      .orderBy(asc(Message.createdAt as any))
      .execute() as Array<{
      id?: string | null;
      chat?: string | null;
      thread?: string | null;
      maker?: string | null;
      role?: string | null;
      content?: string | null;
      status?: string | null;
      createdAt?: string | Date | null;
      toolName?: string | null;
      toolCallId?: string | null;
      metadata?: JsonObjectSource;
    }>;

    return records.map((record) => ({
      id: record.id || '',
      chat: record.chat || null,
      thread: record.thread || resolvedThread.thread,
      maker: record.maker || null,
      role: record.role || null,
      content: record.content || null,
      status: record.status || null,
      createdAt: record.createdAt || null,
      toolName: record.toolName || null,
      toolCallId: record.toolCallId || null,
      metadata: record.metadata || null,
      resource: record.id ? this.resolveDataResource(record.id, context) : null,
    }));
  }

  private datePathFromTimestamp(timestamp: number | undefined): { yyyy: string; MM: string; dd: string } {
    const date = typeof timestamp === 'number' ? new Date(timestamp * 1000) : new Date();
    return {
      yyyy: String(date.getUTCFullYear()),
      MM: String(date.getUTCMonth() + 1).padStart(2, '0'),
      dd: String(date.getUTCDate()).padStart(2, '0'),
    };
  }

  // =========================================================================
  // ID Generation
  // =========================================================================

  generateThreadId(_context: StoreContext, key = generateId('thread')): string {
    return this.generateThreadResourceId({
      key,
      commandKind: 'chat',
      surfaceId: PodChatKitStore.DEFAULT_CHAT_ID,
    });
  }

  generateItemId(itemType: StoreItemType, thread: ThreadMetadata, _context: StoreContext): string {
    const surface = this.commandSurfaceFromResourceRef(thread.parent)
      ?? this.commandSurfaceFromResourceRef(thread.id)
      ?? { commandKind: 'chat' as const, surfaceId: PodChatKitStore.DEFAULT_CHAT_ID };
    return this.generateMessageResourceId({
      key: generateId(itemType.replace('_', '-')),
      commandKind: surface.commandKind,
      surfaceId: surface.surfaceId,
    });
  }

  // =========================================================================
  // Thread Operations (ChatKit thread = our Thread)
  // =========================================================================

  async loadThread(thread: ThreadRef, context: StoreContext): Promise<ThreadMetadata> {
    const cacheKey = this.normalizeThreadCacheKey(thread);
    // 先从缓存获取
    const cached = this.getCachedThreadMetadata(context, cacheKey);
    if (cached) {
      return cached;
    }

    const db = await this.getDb(context);
    const resolvedThread = await this.resolveThreadRef(thread, context);
    const threadRecord = await db.findByIri(Thread, resolvedThread.thread) as ThreadRecord | null;

    if (!threadRecord) {
      throw new Error(`Thread not found: ${resolvedThread.threadId}`);
    }

    const metadata = this.threadRecordToMetadata(threadRecord);
    // 缓存结果
    this.cacheThreadMetadata(context, metadata);
    const surface = this.commandSurfaceFromResourceRef(metadata.parent) ?? this.commandSurfaceFromResourceRef(metadata.id);
    if (surface) {
      this.cacheThreadSurfaceId(context, metadata.id, surface.surfaceId);
    }
    return metadata;
  }

  async claimLegacyTurn(
    thread: ThreadRef, requestId: string, fingerprint: string, context: StoreContext,
  ): Promise<LegacyTurnClaim> {
    const db = await this.getDb(context);
    const { thread: iri, threadId } = await this.resolveThreadRef(thread, context);
    const actor = this.getWebId(context) ?? this.readWebIdFromDatabase(db);
    if (!actor || this.resolveDataResource(threadId, context) !== iri) {
      throw new Error('Thread request claim requires an authenticated actor and canonical Pod Thread');
    }
    const key = createHash('sha256').update(JSON.stringify([actor, requestId])).digest('hex');
    const result = await updateConditionalResource<LegacyTurnClaim>({
      iri, fetch: this.runDocumentFetch(context), columns: Thread.columns, resourceName: 'Thread',
      serialize: values => db.insert(Thread).values({ id: threadId, ...values }).toSPARQL().query,
      update: (quads, readInline) => {
        if (!quads.some(quad => quad.subject.termType === 'NamedNode' && quad.subject.value === iri &&
            quad.predicate.value === RDF_TYPE && quad.object.value === Thread.config.type)) {
          throw new Error('Thread request claim requires an existing Thread');
        }
        const stored = readInline('metadata', LEGACY_TURN_CLAIMS);
        const claims: unknown = stored === undefined ? {} : JSON.parse(stored);
        if (!claims || typeof claims !== 'object' || Array.isArray(claims)) {
          throw new Error('Invalid Thread request claims');
        }
        const previous = Object.getOwnPropertyDescriptor(claims, key);
        if (previous) return { result: previous.value === fingerprint ? 'duplicate' : 'conflict' };
        return {
          result: 'claimed',
          inline: { column: 'metadata', key: LEGACY_TURN_CLAIMS, value: JSON.stringify({ ...claims, [key]: fingerprint }) },
        };
      },
    });
    if (result === 'claimed') await this.invalidateThreadDocumentCache(db, iri);
    return result;
  }

  private async invalidateThreadDocumentCache(db: ReturnType<typeof drizzle>, iri: string): Promise<void> {
    // Conditional HTTP writes bypass the ORM's query executor.
    const document = new URL(iri);
    document.hash = '';
    await db.getDialect().getSPARQLExecutor().invalidateHttpCache(document.href);
  }

  async saveThread(thread: ThreadMetadata, context: StoreContext): Promise<void> {
    const db = await this.getDb(context);
    const now = new Date().toISOString();

    const parent = this.resolveThreadParent(thread, context);
    const commandKind = parent.commandKind;
    const surfaceId = parent.surfaceId;
    const reconcilerOwner = normalizeReconcilerOwner(
      thread.metadata?.reconcilerOwner ?? thread.reconcilerOwner,
      'client',
    );
    const coordination = reconcilerCoordinationMetadata(reconcilerOwner);
    const storedMetadata = withReconcilerCoordinationMetadata(
      this.threadStoredMetadata(thread.metadata),
      reconcilerOwner,
    );
    thread.parent = parent.parent;
    thread.reconcilerOwner = coordination.reconcilerOwner;
    thread.metadata = storedMetadata;
    const metadataObject = this.jsonObjectOrNull(storedMetadata);

    if (commandKind === 'chat') {
      await this.ensureChat(surfaceId, context);
    }

    const threadResourceId = this.buildThreadResourceId({
      id: thread.id,
      commandKind,
      surfaceId,
    });
    thread.id = threadResourceId;
    this.cacheThreadSurfaceId(context, thread.id, surfaceId);
    const threadResource = this.resolveDataResource(threadResourceId, context);

    // 检查 Thread 是否存在
    const existing = await db.findByIri(Thread, threadResource) as ThreadRecord | null;

    if (existing) {
      await updateConditionalResource<void>({
        iri: threadResource, fetch: this.runDocumentFetch(context), columns: Thread.columns, resourceName: 'Thread',
        explicitColumnsOnly: true,
        serialize: values => db.insert(Thread).values({ id: threadResourceId, ...values }).toSPARQL().query,
        update: (_quads, readInline) => {
          const claims = readInline('metadata', LEGACY_TURN_CLAIMS);
          return {
            result: undefined,
            values: {
              parent: parent.parent,
              title: thread.title || null,
              status: this.statusToString(thread.status),
              workspace: thread.workspace || null,
              metadata: claims === undefined ? metadataObject : { ...metadataObject, [LEGACY_TURN_CLAIMS]: claims },
              updatedAt: now,
            },
          };
        },
      });
      await this.invalidateThreadDocumentCache(db, threadResource);
    } else {
      // Insert
      await db.insert(Thread).values({
        id: threadResourceId,
        parent: parent.parent,
        title: thread.title || null,
        status: this.statusToString(thread.status),
        workspace: thread.workspace || null,
        metadata: metadataObject,
        createdAt: new Date(thread.created_at * 1000).toISOString(),
        updatedAt: now,
      });
    }

    // 缓存完整的 Thread metadata；metadata 不包含协议兼容字段。
    const threadMetadata: ThreadMetadata = {
      ...thread,
      parent: parent.parent,
      ...coordination,
      metadata: storedMetadata,
    };
    this.cacheThreadMetadata(context, threadMetadata);
  }

  async loadThreads(
    limit: number,
    after: string | undefined,
    order: string,
    context: StoreContext,
  ): Promise<Page<ThreadMetadata>> {
    const db = await this.getDb(context);
    try {
      const threads = await threadRepository.list(db) as ThreadRecord[];
      const metadataById = new Map<string, ThreadMetadata>();
      for (const thread of threads) {
        const metadata = this.threadRecordToMetadata(thread);
        metadataById.set(metadata.id, metadata);
      }
      for (const cached of this.getCachedThreadMetadataList(context)) {
        metadataById.set(cached.id, cached);
      }
      const threadMetadata = Array.from(metadataById.values());

      // 排序
      threadMetadata.sort((a: ThreadMetadata, b: ThreadMetadata) => {
        const aTime = (a.created_at ?? 0) * 1000;
        const bTime = (b.created_at ?? 0) * 1000;
        return order === 'desc' ? bTime - aTime : aTime - bTime;
      });

      // 分页
      let startIndex = 0;
      if (after) {
        const afterIndex = threadMetadata.findIndex((t: ThreadMetadata) => t.id === after);
        if (afterIndex !== -1) {
          startIndex = afterIndex + 1;
        }
      }

      const slice = threadMetadata.slice(startIndex, startIndex + limit);
      const hasMore = startIndex + limit < threadMetadata.length;

      return {
        data: slice,
        has_more: hasMore,
        after: slice.length > 0 ? slice[slice.length - 1].id : undefined,
      };
    } catch (error) {
      this.logger.error(`Failed to load threads: ${error}`);
      const cached = this.getCachedThreadMetadataList(context);
      return { data: cached.slice(0, limit), has_more: cached.length > limit };
    }
  }

  async deleteThread(thread: ThreadRef, context: StoreContext): Promise<void> {
    const db = await this.getDb(context);
    const resolvedThread = await this.resolveThreadRef(thread, context);
    // 删除关联到此 Thread 的消息
    try {
      await db.delete(Message).where(eq(Message.thread, resolvedThread.thread));
    } catch (err: any) {
      if (!err.message?.includes('404') && !err.message?.includes('Could not retrieve') && !err.message?.includes('Parse error')) {
        throw err;
      }
      this.logger.debug(`Ignoring delete message error: ${err.message}`);
    }

    // 删除 Thread
    try {
      await db.deleteByIri(Thread, resolvedThread.thread);
    } catch (err: any) {
      if (!err.message?.includes('404') && !err.message?.includes('Could not retrieve') && !err.message?.includes('Parse error')) {
        throw err;
      }
      this.logger.debug(`Ignoring delete thread error: ${err.message}`);
    }

    // 清除缓存
    const metadataCache = (context as any)._threadMetadataCache as Map<string, ThreadMetadata> | undefined;
    const surfaceIdCache = (context as any)._threadSurfaceIdCache as Map<string, string> | undefined;
    metadataCache?.delete(resolvedThread.threadId);
    surfaceIdCache?.delete(resolvedThread.threadId);
  }

  // =========================================================================
  // Thread Item Operations (ChatKit items = our Messages)
  // =========================================================================

  async loadThreadItems(
    thread: ThreadRef,
    after: string | undefined,
    limit: number,
    order: string,
    context: StoreContext,
  ): Promise<Page<ThreadItem>> {
    try {
      // The scoped select opens the authoritative Pod and resolves the relative
      // Thread id against it. Resolving the Thread before that binding exists
      // silently produced an empty page for the relative id the API returns.
      const messages = await this.selectMessagesForThread(thread, context);
      const resolvedThread = await this.resolveThreadRef(thread, context);

      // 排序
      messages.sort((a: QueriedMessageRecord, b: QueriedMessageRecord) => {
        const aTime = a.createdAt ? new Date(a.createdAt).getTime() : 0;
        const bTime = b.createdAt ? new Date(b.createdAt).getTime() : 0;
        return order === 'desc' ? bTime - aTime : aTime - bTime;
      });

      // 分页
      let startIndex = 0;
      if (after) {
        const afterIndex = messages.findIndex((m: QueriedMessageRecord) => m.id === after);
        if (afterIndex !== -1) {
          startIndex = afterIndex + 1;
        }
      }

      const slice = messages.slice(startIndex, startIndex + limit);
      const hasMore = startIndex + limit < messages.length;

      return {
        data: slice.map((m: QueriedMessageRecord) => this.messageRecordToItem(m, resolvedThread.threadId)),
        has_more: hasMore,
        after: slice.length > 0 ? slice[slice.length - 1].id : undefined,
      };
    } catch (error) {
      this.logger.error(`Failed to load thread items: ${error}`);
      return { data: [], has_more: false };
    }
  }

  async addThreadItem(thread: ThreadRef, item: ThreadItem, context: StoreContext): Promise<void> {
    const db = await this.getDb(context);
    const resolvedThread = await this.resolveThreadRef(thread, context);
    const itemResourceId = this.buildMessageResourceId({
      id: item.id,
      commandKind: resolvedThread.commandKind,
      surfaceId: resolvedThread.surfaceId,
      createdAt: item.created_at,
    });
    item.id = itemResourceId;
    item.thread_id = resolvedThread.threadId;

    const webId = this.getWebId(context);
    let content = '';
    let role: string = MessageRole.USER;
    let status: string = MessageStatus.COMPLETED;
    let toolName: string | null = null;
    let toolCallId: string | null = null;
    let metadata: Record<string, unknown> | null = null;
    let mentions: string[] = [];
    const threadMetadata = await this.loadThread({ thread_id: resolvedThread.threadId }, context).catch(() => undefined);
    const reconcilerOwner = normalizeReconcilerOwner(
      threadMetadata?.metadata?.reconcilerOwner ?? threadMetadata?.reconcilerOwner,
      'client',
    );

    if (item.type === 'user_message') {
      const userItem = item as UserMessageItem;
      content = userItem.content
        .filter((c) => c.type === 'input_text')
        .map((c) => (c as any).text)
        .join('\n');
      mentions = this.mentionsFromUserMessageContent(userItem.content);
      role = MessageRole.USER;
      status = MessageStatus.SENT;
    } else if (item.type === 'assistant_message') {
      const assistantItem = item as AssistantMessageItem;
      content = assistantItem.content
        .filter((c) => c.type === 'output_text')
        .map((c) => c.text)
        .join('\n');
      role = MessageRole.ASSISTANT;
      status = assistantItem.status || MessageStatus.COMPLETED;
    } else if (item.type === 'client_tool_call') {
      const toolItem = item as ClientToolCallItem;
      content = toolItem.output ?? '';
      role = MessageRole.SYSTEM;
      status = toolItem.status ?? 'pending';
      toolName = toolItem.name;
      toolCallId = toolItem.call_id;
      metadata = {
        ...(toolItem.metadata ?? {}),
        arguments: toolItem.arguments,
        output: toolItem.output,
      };
    } else {
      // 其他类型暂时存储为 JSON
      content = JSON.stringify(item);
      role = MessageRole.SYSTEM;
      status = MessageStatus.COMPLETED;
    }

    const durableMessageMetadata = withProtocolMetadata(
      withReconcilerCoordinationMetadata(
        withoutProtocolProjectionKeys(metadata ?? undefined, [
          'chat_id',
          'thread_id',
          'item_id',
          'commandKind',
          'surface_id',
          'conversationKind',
        ]),
        reconcilerOwner,
      ),
      'chatkit',
      {
        chat_id: resolvedThread.surfaceId,
        thread_id: resolvedThread.threadId,
        item_id: itemResourceId,
      },
    );

    const messageRecord = {
      id: itemResourceId,
      parent: this.resolveDataResource(this.buildMessageParentResourceId(resolvedThread), context),
      chat: resolvedThread.commandKind === 'chat' ? this.buildChatResourceId(resolvedThread.surfaceId) : null,
      thread: resolvedThread.thread,
      maker: role === MessageRole.USER ? webId : null,
      role,
      content,
      status,
      toolName,
      toolCallId,
      metadata: this.jsonObjectOrNull(durableMessageMetadata),
      createdAt: new Date(item.created_at * 1000).toISOString(),
    };

    await db.insert(Message).values(messageRecord);

    // Chat membership is the authoritative wake roster. Task surfaces have no Chat
    // roster and fail closed; message mentions and request metadata cannot grant it.
    const chat = this.serverGroupReconcilerService && role === MessageRole.USER && reconcilerOwner === 'server'
      && resolvedThread.commandKind === 'chat'
      ? await db.findById(Chat, this.buildChatResourceId(resolvedThread.surfaceId))
      : undefined;
    await this.reconcileGroupUserMessage({
      thread: resolvedThread.thread,
      triggerMessage: this.resolveDataResource(itemResourceId, context),
      actor: String(webId ?? context.userId),
      role,
      content,
      reconcilerOwner,
      mentions,
      participants: normalizeAgentUris(chat?.participants),
    });

    // Track this ID to avoid cache timing issues in saveItem
    this.recentlyCreatedIds.add(item.id);
  }

  private async reconcileGroupUserMessage(input: {
    thread: string;
    triggerMessage: string;
    actor: string;
    role: string;
    content: string;
    reconcilerOwner: ReconcilerOwner;
    mentions?: string[];
    participants?: string[];
  }): Promise<void> {
    if (!this.serverGroupReconcilerService || input.role !== MessageRole.USER) {
      return;
    }
    try {
      await this.serverGroupReconcilerService.reconcileThreadMessage({
        thread: input.thread,
        triggerMessage: input.triggerMessage,
        actor: input.actor,
        role: 'user',
        content: input.content,
        reconcilerOwner: input.reconcilerOwner,
        mentions: input.mentions,
        participants: input.participants,
      });
    } catch (error) {
      this.logger.warn(`Failed to enqueue ChatKit group Reconciler wake: ${error}`);
    }
  }

  // Track recently created message IDs to avoid SELECT cache timing issues
  private recentlyCreatedIds = new Set<string>();

  async saveItem(thread: ThreadRef, item: ThreadItem, context: StoreContext): Promise<void> {
    const db = await this.getDb(context);
    const resolvedThread = await this.resolveThreadRef(thread, context);

    // 准备更新数据
    let content = '';
    let status: string | null = null;
    let metadata: Record<string, unknown> | null = null;

    if (item.type === 'user_message') {
      const userItem = item as UserMessageItem;
      content = userItem.content
        .filter((c) => c.type === 'input_text')
        .map((c) => (c as any).text)
        .join('\n');
    } else if (item.type === 'assistant_message') {
      const assistantItem = item as AssistantMessageItem;
      content = assistantItem.content
        .filter((c) => c.type === 'output_text')
        .map((c) => c.text)
        .join('\n');
      status = assistantItem.status || MessageStatus.COMPLETED;
    } else if (item.type === 'client_tool_call') {
      const toolItem = item as ClientToolCallItem;
      content = toolItem.output ?? '';
      status = toolItem.status ?? 'pending';
      metadata = {
        ...(toolItem.metadata ?? {}),
        arguments: toolItem.arguments,
        output: toolItem.output,
      };
    }

    const itemResourceId = this.buildMessageResourceId({
      id: item.id,
      commandKind: resolvedThread.commandKind,
      surfaceId: resolvedThread.surfaceId,
      createdAt: item.created_at,
    });

    const values: Record<string, unknown> = { content };
    if (status !== null) values.status = status;
    if (metadata !== null) values.metadata = metadata;

    // 如果是最近创建的消息，其 RDF 已由 addThreadItem 写入，直接条件更新即可
    const wasRecentlyCreated = this.recentlyCreatedIds.has(itemResourceId);
    if (wasRecentlyCreated) {
      this.recentlyCreatedIds.delete(itemResourceId);
      item.id = itemResourceId;
      item.thread_id = resolvedThread.threadId;
      await this.updateConditionalMessage(context, itemResourceId, values);
      return;
    }

    // 对于非最近创建的消息，使用普通流程
    const existingItems = (await this.selectMessagesForThread(thread, context))
      .filter((message) => message.id === itemResourceId);
    const existing = existingItems.length > 0 ? existingItems[0] : null;

    if (existing) {
      item.id = itemResourceId;
      item.thread_id = resolvedThread.threadId;
      await this.updateConditionalMessage(context, existing.id, values);
    } else {
      // Create new record
      await this.addThreadItem(thread, item, context);
    }
  }

  /**
   * Conditionally update a Message through the shared strong-ETag serializer.
   *
   * The previous hand-rolled SPARQL UPDATE wrote `metadata` as a flat literal and
   * never updated the inline child node, so nested metadata (protocols/arguments/
   * output with quotes) became invalid JSON on the Pod and was lost on reload. See
   * docs/issues/chatkit-metadata-roundtrip.md. This reuses the ORM INSERT serializer
   * (which emits the correct nested child triples) inside the existing
   * `updateConditionalResource` document boundary.
   */
  private async updateConditionalMessage(
    context: StoreContext,
    messageResourceId: string,
    values: Record<string, unknown>,
  ): Promise<void> {
    const db = await this.getDb(context);
    const iri = this.resolveDataResource(messageResourceId, context);
    await updateConditionalResource<void>({
      iri, fetch: this.runDocumentFetch(context), columns: Message.columns,
      serialize: insert => db.insert(Message).values({ id: messageResourceId, ...insert }).toSPARQL().query,
      update: quads => {
        // The ORM serializer applies column defaults (role/createdAt). Carry the existing
        // values so they are replaced in place rather than appended as a second value.
        const stable = { ...values };
        for (const field of ['role', 'createdAt'] as const) {
          const predicate = Message.columns[field].options.predicate;
          const current = predicate ? resourceLiteral(quads, iri, predicate) : undefined;
          if (current !== undefined) stable[field] = current;
        }
        return { result: undefined, values: stable };
      },
    });
  }

  private async directDeleteMessage(
    context: StoreContext,
    resource?: string | null,
  ): Promise<void> {
    if (!resource) {
      throw new Error('Cannot delete message without resource');
    }

    const cachedFetch = (context as any)._cachedFetch as typeof fetch | undefined;
    if (!cachedFetch) {
      throw new Error('No cached session for direct DELETE - call getDb first');
    }

    const hashIndex = resource.lastIndexOf('#');
    const resourceUrl = hashIndex >= 0 ? resource.slice(0, hashIndex) : resource;
    const sparql = `DELETE WHERE { <${resource}> ?p ?o . }`;

    const response = await cachedFetch(resourceUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/sparql-update' },
      body: sparql,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Direct message delete failed: ${response.status} ${response.statusText} - ${text}`);
    }
  }

  async loadItem(thread: ThreadRef, itemId: string, context: StoreContext, purpose?: 'history-import'): Promise<ThreadItem> {
    const db = await this.getDb(context);
    const resolvedThread = await this.resolveThreadRef(thread, context);
    const id = this.toResourceRelation(Message, itemId, context);
    if (!this.isBaseRelativeDataResourceId(id)) throw new Error('Invalid message reference in the selected Pod');
    const item = await db.findById(Message, id) as QueriedMessageRecord | null;
    if (!item || item.id !== id || item.thread !== resolvedThread.thread) {
      throw new Error(`Item not found: ${itemId}`);
    }
    // Legacy display also renders system records. Never import their serialized
    // payload or tool output as an assistant reply.
    if (purpose === 'history-import' && item.role !== MessageRole.USER && item.role !== MessageRole.ASSISTANT) {
      throw new Error('Select user or assistant text from the original Thread');
    }
    return this.messageRecordToItem(item, resolvedThread.threadId);
  }

  async deleteThreadItem(thread: ThreadRef, itemId: string, context: StoreContext): Promise<void> {
    const target = (await this.selectMessagesForThread(thread, context))
      .find((message) => message.id === itemId);
    if (!target) {
      return;
    }

    await this.directDeleteMessage(context, target.resource);
  }

  // =========================================================================
  // Attachment Operations (存 Pod 文件)
  // =========================================================================

  async saveAttachment(attachment: Attachment, _context: StoreContext): Promise<void> {
    this.logger.info(`Attachment saved: ${attachment.id} (${attachment.name})`);
  }

  async loadAttachment(attachmentId: string, _context: StoreContext): Promise<Attachment> {
    throw new Error(`Attachment not found: ${attachmentId}`);
  }

  async deleteAttachment(attachmentId: string, _context: StoreContext): Promise<void> {
    this.logger.info(`Attachment deleted: ${attachmentId}`);
  }

  // =========================================================================
  // Run Operations
  // =========================================================================

  async finishOwnedRun(proposed: RunRecordData, owner: string, context: StoreContext): Promise<boolean> {
    if (typeof owner !== 'string' || !owner.trim() || !isRunFinishStatus(proposed.status)) return false;
    const db = await this.getDb(context);
    const iri = this.resolveDataResource(proposed.id, context);
    const merged = await updateConditionalResource<RunRecordData | undefined>({
      iri, fetch: this.runDocumentFetch(context), columns: Run.columns, explicitColumnsOnly: true,
      serialize: values => db.insert(Run).values({ id: proposed.id, ...values }).toSPARQL().query,
      update: (quads, readInline) => {
        const current = this.readRunDocumentState(quads, iri, proposed.updatedAt, proposed.createdAt);
        if (current.status !== RunStatus.RUNNING || current.leaseOwner !== owner ||
            readRunProjectionMarker(readInline('metadata', RUN_PROJECTION_METADATA)) ||
            readPendingRunDelivery(readInline('metadata', RUN_PENDING_DELIVERY_METADATA))) {
          return { result: undefined };
        }
        const result = mergeRunCancellation({ ...proposed, ...current, ...runFinishChanges(proposed) }, current);
        const values = this.runValues(result);
        const finishValues = Object.fromEntries(
          [...Object.keys(runFinishChanges(result)), 'cancelRequestedAt'].map(key => [key, values[key]]),
        );
        const metadataChanges = runFinishMetadataChanges(result, {
          approvalSessionKey: readInline('metadata', 'approvalSessionKey'),
          waitingTool: this.parseJsonObject(readInline('metadata', 'waitingTool')),
        });
        result.metadata = { ...proposed.metadata, ...metadataChanges };
        return { result, values: finishValues,
          inline: Object.entries(metadataChanges).map(([key, value]) => ({ column: 'metadata', key, value })),
        };
      },
    });
    if (!merged) return false;
    await this.invalidateInlineCache(db);
    Object.assign(proposed, runFinishChanges(merged), { cancelRequestedAt: merged.cancelRequestedAt });
    if (merged.metadata !== undefined) proposed.metadata = merged.metadata;
    return true;
  }

  async saveRun(run: RunRecordData, context: StoreContext): Promise<void> {
    const db = await this.getDb(context);
    run.id = buildRunResourceId(run);
    await this.invalidateInlineCache(db);
    const existing = await db.findById(Run, run.id) as RunRecord | null;
    if (!existing) {
      await db.insert(Run).values({ id: run.id, ...this.runValues(run) });
      await this.invalidateInlineCache(db);
      return;
    }
    const merged = await this.updateRunDocument(run, context);
    await this.invalidateInlineCache(db);
    Object.assign(run, merged);
  }

  public async createQueuedRunIfAbsent(
    run: RunRecordData,
    context: StoreContext,
  ): Promise<CreateQueuedRunResult> {
    const runId = buildRunResourceId(run);
    if (run.status !== RunStatus.QUEUED) throw new Error('Run create-if-absent only creates a queued Run');
    if (!run.task) throw new Error('Scheduled Run create-if-absent requires a Task Run');
    if (!run.thread || !run.workspace || !run.runner) {
      throw new Error('Queued Run requires a Thread, workspace and runner');
    }
    if (!Number.isSafeInteger(run.createdAt) || run.createdAt < 0 ||
        !Number.isSafeInteger(run.updatedAt) || run.updatedAt < 0) {
      throw new Error('Queued Run requires finite creation and update timestamps');
    }
    const db = await this.getDb(context);
    const iri = this.resolveDataResource(runId, context);
    return updateConditionalResource<CreateQueuedRunResult>({
      iri, fetch: this.runDocumentFetch(context), columns: Run.columns, allowCreate: true,
      serialize: values => db.insert(Run).values({ id: runId, ...values }).toSPARQL().query,
      update: quads => {
        // Presence of the exact NamedNode subject is the whole decision. It is
        // deliberately not parsed as lifecycle state: a subject another writer
        // already advanced (or one whose leftovers are unreadable) must never be
        // rewritten by a recovery retry.
        const existing = quads.some(quad => quad.subject.termType === 'NamedNode' && quad.subject.value === iri);
        if (existing) return { result: { outcome: 'existing', runId } };
        return { result: { outcome: 'created', runId }, values: this.runValues(run) };
      },
    });
  }

  /** Publish the origin's staged identity, independently of the device receipt or its body. */
  public async publishPendingLocalRun(
    pending: PendingLocalRunDispatch,
    origin: Pick<RunProjectionScope, 'webId' | 'podIri'>,
    context: StoreContext,
  ): Promise<void> {
    const { runId, requestId, targetDeviceId, projection } = pending;
    assertCanonicalRunId(runId);
    if (!validProjectionLabel(requestId) || !validProjectionLabel(targetDeviceId)) {
      throw new Error('Invalid pending Run delivery');
    }
    await this.assertProjectionPodOwner(origin, context);
    const db = await this.getDb(context);
    const iri = this.resolveDataResource(runId, context);
    const values = this.runValues(localRunShell(runId, projection));
    delete values.metadata;
    await updateConditionalResource<void>({
      iri, fetch: this.runDocumentFetch(context), columns: Run.columns, allowCreate: true,
      serialize: row => db.insert(Run).values({ id: runId, ...row }).toSPARQL().query,
      update: (quads, readInline, matches) => {
        const accepted = readRunProjectionMarker(readInline('metadata', RUN_PROJECTION_METADATA));
        if (accepted) {
          if (accepted.deviceId !== targetDeviceId) throw new Error('Run was accepted by another execution device');
          return { result: undefined };
        }
        if (quads.some(quad => quad.subject.termType === 'NamedNode' && quad.subject.value === iri)) {
          const existing = readPendingRunDelivery(readInline('metadata', RUN_PENDING_DELIVERY_METADATA));
          if (existing?.requestId !== requestId || existing.targetDeviceId !== targetDeviceId || !matches({
            thread: values.thread, workspace: values.workspace, runner: values.runner, task: values.task,
            delivery: values.delivery, trigger: values.trigger, createdAt: values.createdAt,
          })) {
            throw new Error('Existing Run belongs to another delivery');
          }
          return { result: undefined };
        }
        return {
          result: undefined, values,
          inline: { column: 'metadata', key: RUN_PENDING_DELIVERY_METADATA, value: { requestId, targetDeviceId } },
        };
      },
    });
    // The Run authority marker must be visible before the Thread: a Thread
    // without it would be continuable as legacy ChatKit on another device.
    if (projection.createThread) await this.initializeAcceptedThread(projection, context);
  }

  /** Initialize or attach a queued Pod Run using a committed device receipt. */
  public async initializeAcceptedRun(
    dispatch: Pick<LocalRunDispatchStore, 'requireProjection' | 'confirmProjectionInitialized'>,
    runId: string,
    scope: RunProjectionScope,
    context: StoreContext,
  ): Promise<LocalRunDispatchReceipt> {
    const { receipt, seed } = dispatch.requireProjection(runId, scope);
    const db = await this.getDb(context);
    await this.assertProjectionScope(scope, context);
    const iri = this.resolveDataResource(runId, context);
    if (seed.specification !== undefined) {
      if (seed.runner !== 'pi:pi' || !seed.task) throw new Error('A worker specification requires a bound Pi Task');
      assertWorkerSpecificationLocation(seed.specification, seed.workspace, scope.podIri);
      this.resolveOwnedTaskDocument(seed.task, scope.podIri.replace(/\/$/, ''), context);
    }
    const shell = localRunShell(runId, seed);
    await updateConditionalResource<void>({
      iri, fetch: this.runDocumentFetch(context), columns: Run.columns, allowCreate: true,
      serialize: values => db.insert(Run).values({ id: runId, ...values }).toSPARQL().query,
      update: (quads, readInline, matches) => {
        const current = readRunProjectionMarker(readInline('metadata', RUN_PROJECTION_METADATA));
        if (current) {
          if (current.deviceId !== receipt.targetDeviceId || current.attemptId !== receipt.attemptId
            || current.specification !== seed.specification) {
            throw new Error('Run projection is bound to another execution attempt');
          }
          return { result: undefined };
        }
        const exists = quads.some(quad => quad.subject.termType === 'NamedNode' && quad.subject.value === iri);
        if (exists) {
          const pending = readPendingRunDelivery(readInline('metadata', RUN_PENDING_DELIVERY_METADATA));
          if (pending && (pending.requestId !== receipt.requestId || pending.targetDeviceId !== receipt.targetDeviceId ||
              !matches({ createdAt: this.timestampToIso(seed.createdAt) }))) {
            throw new Error('Run receipt does not match the pending delivery');
          }
          const column = (key: 'status' | 'prompt' | 'externalRunId' | 'leaseOwner' | 'cancelRequestedAt') =>
            resourceLiteral(quads, iri, Run.columns[key].options.predicate!);
          if (column('status') !== 'queued' || column('prompt') !== undefined || column('externalRunId') !== undefined ||
              column('leaseOwner') !== undefined || column('cancelRequestedAt') !== undefined || !matches({
                runner: shell.runner, thread: shell.thread, workspace: shell.workspace,
                task: shell.task ?? null, delivery: shell.delivery ?? null, trigger: shell.trigger ?? null,
              })) {
            throw new Error('Existing Run cannot be attached to a local execution');
          }
        }
        const values = exists ? undefined : this.runValues(shell);
        if (values) delete values.metadata;
        return {
          result: undefined,
          values,
          inline: {
            column: 'metadata', key: RUN_PROJECTION_METADATA,
            value: { version: 0, digest: '0'.repeat(64), deviceId: receipt.targetDeviceId, attemptId: receipt.attemptId,
              ...(seed.specification !== undefined && { specification: seed.specification }) },
          },
        };
      },
    });
    // The Run authority marker must be visible before the Thread, for the same
    // reason as publishPendingLocalRun. The receipt is confirmed only after both.
    if (seed.createThread) await this.initializeAcceptedThread(seed, context);
    dispatch.confirmProjectionInitialized(receipt);
    return receipt;
  }

  private async initializeAcceptedThread(
    seed: { thread: string; workspace: string; createdAt: number },
    context: StoreContext,
  ): Promise<void> {
    const resourceId = getThreadIdFromRef({ thread_id: seed.thread });
    const parent = getThreadParent({ id: resourceId });
    if (!isBaseRelativeThreadResourceId(resourceId) || parent?.kind !== 'chat' ||
        this.resolveDataResource(resourceId, context) !== seed.thread) {
      throw new Error('New local Thread is outside the execution Pod');
    }
    await this.ensureChat(parent.key, context);
    const db = await this.getDb(context);
    const createdAt = new Date(seed.createdAt * 1000).toISOString();
    await updateConditionalResource<void>({
      iri: seed.thread, fetch: this.runDocumentFetch(context), columns: Thread.columns,
      resourceName: 'Thread', allowCreate: true,
      serialize: values => db.insert(Thread).values({ id: resourceId, ...values }).toSPARQL().query,
      update: quads => {
        if (quads.some(quad => quad.subject.termType === 'NamedNode' && quad.subject.value === seed.thread)) {
          return { result: undefined };
        }
        return {
          result: undefined,
          values: {
            parent: parent.parent, workspace: seed.workspace, status: 'active',
            metadata: reconcilerCoordinationMetadata('client'), createdAt, updatedAt: createdAt,
          },
        };
      },
    });
  }

  /** Restore the Pod Run from local acceptance if it was never written, then send the status. */
  public async syncNextLocalRunProjection(
    projections: Pick<RunProjectionOutbox, 'syncNext'>,
    dispatch: Pick<LocalRunDispatchStore, 'requireProjection' | 'confirmProjectionInitialized' | 'nextUnprojectedRun'>,
    scope: RunProjectionScope,
    context: StoreContext,
  ): Promise<boolean> {
    const synced = await projections.syncNext(async projection => {
      const { attemptId } = await this.initializeAcceptedRun(dispatch, projection.runId, scope, context);
      return this.projectRunStatus(projection, { ...scope, attemptId }, context);
    });
    if (synced) return true;
    const runId = dispatch.nextUnprojectedRun();
    if (!runId) return false;
    await this.initializeAcceptedRun(dispatch, runId, scope, context);
    return true;
  }

  /**
   * Apply only the local execution's status. The Run is opened through the
   * authenticated owner store, and the confirmation shares its document ETag.
   */
  public async projectRunStatus(
    projection: RunProjection,
    binding: RunProjectionScope & { attemptId: string },
    context: StoreContext,
  ): Promise<RunProjectionConfirmation> {
    const snapshot = validateRunProjection(projection);
    const db = await this.getDb(context);
    await this.assertProjectionScope(binding, context);
    if (!validProjectionLabel(binding.attemptId)) throw new Error('Invalid Run projection execution attempt');
    const iri = this.resolveDataResource(snapshot.runId, context);
    const digest = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
    // The exact accepted state this call proved (or replayed) on the Run
    // document. A terminal status is only reconciled against the approval
    // Session after this same document read/write established it.
    let admitted: {
      status: RunRecordData['status'];
      runThread: string | undefined;
      runTask?: string;
      runWorkspace?: string;
      runRunner?: string;
      evidenceVersion?: SpecificationVersion;
      runCreatedAt: string | undefined;
      delivery: RunApprovalDeliveryMarker | undefined;
    } | undefined;
    const confirmation = await updateConditionalResource<RunProjectionConfirmation>({
      iri, fetch: this.runDocumentFetch(context), columns: Run.columns, explicitColumnsOnly: true,
      serialize: values => db.insert(Run).values({ id: snapshot.runId, ...values }).toSPARQL().query,
      update: (quads, readInline) => {
        const current = this.readRunDocumentState(quads, iri, snapshot.updatedAt);
        const committed = readRunProjectionMarker(readInline('metadata', RUN_PROJECTION_METADATA));
        if (!committed) throw new Error('Run is not bound to an accepted local execution');
        if (committed.deviceId !== binding.deviceId || committed.attemptId !== binding.attemptId) {
          throw new Error('Run projection is bound to another execution attempt');
        }
        const readAdmitted = (status: RunRecordData['status']) => {
          admitted = { status, runThread: undefined, runCreatedAt: undefined, delivery: undefined };
          if (!isTerminalProjection(status)) return;
          // The attempt just verified and its acknowledgement share this Run ETag.
          // A retry must use the newly read document, never a later Pod observation.
          const evidenceVersion = status === RunStatus.CANCELLED
            ? undefined : executionEvidenceVersion(specificationInDocument(quads, iri));
          try {
            admitted = {
              status, evidenceVersion,
              runThread: readRunRelation(quads, iri, Run.columns.thread.options.predicate!),
              runTask: readRunRelation(quads, iri, Run.columns.task.options.predicate!),
              runWorkspace: readRunRelation(quads, iri, Run.columns.workspace.options.predicate!),
              runRunner: resourceLiteral(quads, iri, Run.columns.runner.options.predicate!),
              runCreatedAt: resourceLiteral(quads, iri, Run.columns.createdAt.options.predicate!),
              delivery: this.readStoredRunApprovalDelivery(readInline('metadata', RUN_APPROVAL_DELIVERY_METADATA)),
            };
          } catch {
            // An unreadable Thread/createdAt cannot authorize a Session patch,
            // and must not fail the Run projection that is already confirmed.
          }
        };
        if (committed.version >= snapshot.version) {
          if (committed.version === snapshot.version && committed.digest !== digest) {
            throw new Error('Run projection version is already committed with another state');
          }
          // A replay of the same version/digest (or an already later state)
          // still confirms the exact attempt, so a terminal Session left
          // paused by an interrupted Run -> Session write is repaired below.
          readAdmitted(current.status);
          return { result: { runId: snapshot.runId, version: committed.version } };
        }
        const merged = mergeRunCancellation({
          status: snapshot.status, completedAt: snapshot.completedAt, updatedAt: snapshot.updatedAt,
        }, current);
        readAdmitted(merged.status);
        return {
          result: { runId: snapshot.runId, version: snapshot.version },
          values: {
            status: merged.status, startedAt: this.timestampToIso(snapshot.startedAt ?? current.startedAt),
            completedAt: this.timestampToIso(merged.completedAt),
            updatedAt: this.timestampToIso(Math.max(current.updatedAt, snapshot.updatedAt)),
          },
          inline: {
            column: 'metadata', key: RUN_PROJECTION_METADATA,
            value: { version: snapshot.version, digest, deviceId: binding.deviceId, attemptId: binding.attemptId,
              ...(committed.specification !== undefined && { specification: committed.specification }) },
          },
        };
      },
    });
    const terminal = admitted;
    if (terminal && isTerminalRunStatus(terminal.status)) {
      let placedRole: AgentRole | undefined;
      if (terminal.runTask && terminal.runWorkspace && terminal.runCreatedAt && terminal.runThread && terminal.runRunner) {
        const completed = {
          taskRef: terminal.runTask, workspace: terminal.runWorkspace, thread: terminal.runThread,
          runner: terminal.runRunner,
          runId: snapshot.runId, createdAt: Date.parse(terminal.runCreatedAt) / 1000,
          status: terminal.status, scope: binding,
        };
        placedRole = await this.finalizePlacedTask(completed, context);
        if (placedRole === 'worker' && terminal.status !== RunStatus.CANCELLED) {
          await this.publishPlacedWorkerEvidence({ ...completed, evidenceVersion: terminal.evidenceVersion }, context);
        }
      }
      await this.finalizeRunApprovalSession({
        runId: snapshot.runId, scope: binding, context, status: terminal.status,
        runThread: terminal.runThread, runCreatedAt: terminal.runCreatedAt, delivery: terminal.delivery,
      });
      if (placedRole) await this.emitPlacedRunFinished(snapshot.runId, terminal.runTask!, terminal.status, context);
    }
    return confirmation;
  }

  /** The same terminal event an in-process Task Run emits, read from the committed Run and its Task. */
  private async emitPlacedRunFinished(
    runId: string, taskRef: string, status: TerminalRunStatus, context: StoreContext,
  ): Promise<void> {
    if (!this.onRunFinished) return;
    try {
      const run = await this.loadCommittedRun(runId, context);
      const task = await this.loadCommittedTask(taskRef, context);
      await this.onRunFinished(buildRunFinishedEvent({ run, status, taskMetadata: task.metadata, context }), context);
      this.runFinishedFailures.delete(runId);
    } catch (error) {
      const failure = this.runFinishedFailures.get(runId) ?? { since: Date.now(), attempts: 0 };
      failure.attempts += 1;
      if (failure.attempts < RUN_FINISHED_MIN_ATTEMPTS || Date.now() - failure.since < RUN_FINISHED_RETRY_MS) {
        this.runFinishedFailures.set(runId, failure);
        throw error;
      }
      this.runFinishedFailures.delete(runId);
      this.logger.error(`Completion of device Run ${runId} could not be handled and will not be retried: ${String(error)}`);
    }
  }

  /**
   * Report on a Task another client offered to this owner's device, without replacing anything else in it.
   * Only an open offer changes: a cancellation or an earlier result wins, and `false` tells the caller so.
   */
  public async settleOfferedTask(
    taskRef: string, change: { status: TaskRecordData['status']; notes: string }, context: StoreContext,
  ): Promise<boolean> {
    const db = await this.getDb(context);
    const root = this.ensurePodBaseUrlCache(context, db)?.replace(/\/$/, '');
    if (!root) throw new Error('Authoritative Pod storage binding unavailable');
    const { taskId, iri } = this.resolveOwnedTaskDocument(taskRef, root, context);
    const statusPredicate = Task.columns.status.options.predicate;
    if (!statusPredicate) throw new Error('Task column has no predicate: status');
    return updateConditionalResource<boolean>({
      iri, resourceName: 'Task', explicitColumnsOnly: true,
      fetch: this.runDocumentFetch(context), columns: Task.columns,
      serialize: values => db.insert(Task).values({ id: taskId, ...values }).toSPARQL().query,
      update: (quads) => {
        const status = resourceLiteral(quads, iri, statusPredicate);
        if (status !== TaskStatus.ACTIVE && status !== TaskStatus.BLOCKED) return { result: false };
        return { result: true, values: { ...change, updatedAt: new Date() } };
      },
    });
  }

  /** Publish the terminal result of an already accepted, deterministic one-shot Task and return its trusted role. */
  private async finalizePlacedTask(input: {
    taskRef: string;
    workspace: string;
    runner: string;
    runId: string;
    createdAt: number;
    status: RunRecordData['status'];
    scope: RunProjectionScope;
  }, context: StoreContext): Promise<AgentRole | undefined> {
    const db = await this.getDb(context);
    const root = this.ensurePodBaseUrlCache(context, db)?.replace(/\/$/, '');
    if (!root) throw new Error('Authoritative Pod storage binding unavailable');
    const { taskId, iri } = this.resolveOwnedTaskDocument(input.taskRef, root, context);
    const status = input.status === RunStatus.COMPLETED ? TaskStatus.COMPLETED
      : input.status === RunStatus.CANCELLED ? TaskStatus.CANCELLED : TaskStatus.FAILED;
    // The conditional update may run more than once; only the last decision is reported.
    let skipped: PlacedTaskSkipReason | undefined;
    const skip = (reason: PlacedTaskSkipReason) => {
      skipped = reason;
      return { result: undefined };
    };
    const role = await updateConditionalResource<AgentRole | undefined>({
      iri, resourceName: 'Task', allowCreate: true, explicitColumnsOnly: true,
      fetch: this.runDocumentFetch(context), columns: Task.columns,
      serialize: values => db.insert(Task).values({ id: taskId, ...values }).toSPARQL().query,
      update: (quads, readInline) => {
        skipped = undefined;
        const task = this.readTaskExecutionBindingState(quads, iri);
        if (!task.exists) return skip('task-missing');
        if (task.triggerKind !== TaskTriggerKind.ONCE) return skip('not-one-shot');
        if (task.ambiguous || task.ambiguousDocument || !task.metadataOwned) return skip('ambiguous-task');
        if (task.runner !== input.runner || task.deviceId !== input.scope.deviceId ||
            task.authBinding?.webId !== input.scope.webId ||
            task.createdAt === undefined || task.createdAt !== input.createdAt ||
            task.workspace !== input.workspace || task.updatedAt === undefined) {
          return skip('binding-mismatch');
        }
        if (task.status !== status && task.status !== TaskStatus.ACTIVE && task.status !== TaskStatus.BLOCKED) {
          return skip('status-conflict');
        }
        const agentRole = readInline('metadata', 'agentRole');
        const parentTaskId = task.parentTaskId;
        if (agentRole === undefined) return skip('no-agent-role');
        if (agentRole !== 'superagent' && agentRole !== 'worker') return skip('unknown-agent-role');
        if (agentRole === 'worker' && !parentTaskId) return skip('worker-without-parent');
        const occurrence = placedOnceWorkerInvocation({
          triggerKind: TaskTriggerKind.ONCE, createdAt: task.createdAt,
          metadata: { agentRole, parentTaskId, [TASK_EXECUTION_DEVICE_METADATA]: task.deviceId },
        })!;
        const { runId } = scheduledTaskOccurrenceIdentity({
          taskId, schedule: 'manual', invocationId: occurrence.id, scheduledFor: occurrence.at,
        });
        if (runId !== input.runId) return skip('run-mismatch');
        // A prior attempt may have finalized the Task and failed before publishing Evidence.
        if (task.status === status) return { result: agentRole };
        const raw = readInline('metadata', 'xpod');
        const schedule = raw ? this.getXpodMetadata({ xpod: JSON.parse(raw) as unknown }) : undefined;
        if (!schedule) return skip('schedule-unreadable');
        return {
          result: agentRole,
          values: { status, updatedAt: new Date(Math.max(nowTimestamp(), task.updatedAt + 1) * 1000) },
          inline: { column: 'metadata', key: 'xpod', value: { ...schedule, lastRunAt: occurrence.at } },
        };
      },
    });
    if (role === undefined && skipped) {
      // Identifiers only: never the Task prompt, metadata values or conversation.
      const line = `Placed Task finalization skipped: reason=${skipped} taskId=${taskId} runId=${input.runId} ` +
        `deviceId=${input.scope.deviceId} runStatus=${input.status}`;
      // A Task that is not a placed one-shot Agent Task is expected here; anything else is an anomaly.
      if (skipped === 'not-one-shot' || skipped === 'no-agent-role') this.logger.debug(line);
      else this.logger.warn(line);
    }
    return role;
  }

  /** One append-only receipt for the original accepted Run, without its private conversation. */
  private async publishPlacedWorkerEvidence(input: {
    taskRef: string; thread: string; runId: string; workspace: string;
    createdAt: number; status: RunRecordData['status']; evidenceVersion?: SpecificationVersion;
  }, context: StoreContext): Promise<void> {
    const db = await this.getDb(context);
    const values = {
      evidenceKind: EvidenceKind.RUNTIME_LOG, ...input.evidenceVersion,
      about: input.taskRef, task: input.taskRef, run: input.runId, thread: input.thread,
      source: input.workspace, outcome: input.status,
      summary: `Placed Worker finished with status ${input.status}`,
      createdAt: new Date(input.createdAt * 1000),
    };
    const id = this.resolveInsertResourceId(evidenceResource, placedWorkerEvidenceKey(input.runId), values, 'ev');
    const iri = evidenceResource.buildIriForDatabase(db, id);
    await updateConditionalResource<void>({
      iri, resourceName: 'Evidence', allowCreate: true,
      fetch: this.runDocumentFetch(context), columns: evidenceResource.columns,
      serialize: fields => db.insert(evidenceResource).values({ id, ...fields }).toSPARQL().query,
      update: (quads, _readInline, matches) => {
        if (!quads.some(quad => quad.subject.termType === 'NamedNode' && quad.subject.value === iri)) {
          return { result: undefined, values };
        }
        // Explicit nulls also require absence on untracked receipts during replay.
        if (!matches({
          task: values.task, run: values.run, thread: values.thread, outcome: values.outcome,
          specification: input.evidenceVersion?.specification ?? null,
          specEtag: input.evidenceVersion?.specEtag ?? null,
          specRevision: input.evidenceVersion?.specRevision ?? null,
        })) {
          throw new Error('Existing Worker Evidence has a different Run binding');
        }
        return { result: undefined };
      },
    });
  }

  /** Read the attempt-bound delivery marker without failing the Run projection on unrelated malformed data. */
  private readStoredRunApprovalDelivery(value: string | undefined): RunApprovalDeliveryMarker | undefined {
    if (value === undefined) return undefined;
    try {
      return readRunApprovalDeliveryMarker(value);
    } catch {
      return undefined;
    }
  }

  /**
   * Finalize the one synthetic approval Session that `publishPendingRunApproval`
   * already created for this accepted attempt, once its native Run is terminal.
   *
   * The deterministic Session id is derived from the same Run and attempt. It is
   * eligible only when this Run's persisted approval marker names the same
   * device/attempt and every bound Approval references that exact Session for
   * this owner and Thread. A missing, replaced or unrelated attempt therefore
   * never reaches another Session. Only an existing Session is patched; this
   * never creates a second one and never reopens a terminal Session. A failure
   * here leaves the Run projection unconfirmed so the same version replay
   * repairs the Session.
   */
  private async finalizeRunApprovalSession(input: {
    runId: string;
    scope: RunProjectionScope & { attemptId: string };
    context: StoreContext;
    status: RunRecordData['status'];
    runThread: string | undefined;
    runCreatedAt: string | undefined;
    delivery: RunApprovalDeliveryMarker | undefined;
  }): Promise<void> {
    const { delivery, runThread, scope } = input;
    if (!runThread || !delivery || delivery.deviceId !== scope.deviceId || delivery.attemptId !== scope.attemptId) return;
    const approvals = Object.values(delivery.bindings);
    if (approvals.length === 0) return;
    const runCreatedAt = new Date(input.runCreatedAt ?? NaN);
    if (!Number.isFinite(runCreatedAt.getTime())) return;
    const status: SessionStatus = input.status === RunStatus.FAILED ? 'error' : 'completed';
    const sessionKey = createHash('sha256').update(JSON.stringify([input.runId, scope.attemptId])).digest('hex');
    const session = { id: sessionResource.buildId({ id: `run_${sessionKey.slice(0, 32)}`, createdAt: runCreatedAt }) };
    const db = await this.getDb(input.context);
    const sessionIri = db.resolveRowIri(sessionResource, session);
    for (const approvalIri of approvals) {
      if (!this.belongsToTaskApprovalPod(approvalIri, input.context)) return;
      // Propagate a failed read so the outbox retries this terminal projection.
      const row = await this.readTaskApproval(approvalIri, input.context);
      if (!row || row.session !== sessionIri || row.assignedTo !== scope.webId ||
          !row.thread || !this.sameApprovalThread(db, row.thread, runThread)) return;
      if (row.status === 'pending' || row.status === 'handling') await this.closeUnansweredApproval(approvalIri, row.id, input.context);
    }
    try {
      await updateConditionalResource<void>({
        iri: sessionIri, fetch: this.runDocumentFetch(input.context), columns: sessionResource.columns,
        explicitColumnsOnly: true,
        serialize: values => db.insert(sessionResource).values({ id: session.id, ...values }).toSPARQL().query,
        update: quads => {
          // The patch is still conditional on the same exact identity the
          // Approval referenced. An unreadable document writes nothing.
          const scalar = (key: 'owner' | 'thread' | 'status') => {
            const predicate = sessionResource.columns[key].options.predicate!;
            const values = quads.filter(quad => quad.subject.termType === 'NamedNode'
              && quad.subject.value === sessionIri && quad.predicate.value === predicate);
            const termType = key === 'status' ? 'Literal' : 'NamedNode';
            return values.length === 1 && values[0].object.termType === termType ? values[0].object.value : undefined;
          };
          const owner = scalar('owner');
          const thread = scalar('thread');
          const current = scalar('status');
          if (owner !== scope.webId || !this.sameApprovalThread(db, thread, runThread) ||
              this.isTerminalSessionStatus(current) || current === undefined) return { result: undefined };
          return { result: undefined, values: { status, updatedAt: new Date() } };
        },
      });
    } catch (error) {
      // A Session that no longer exists is not created here and must not block
      // the already-confirmed Run. Any other failure keeps the projection
      // unconfirmed so its same version is retried and the Session repaired.
      if (error instanceof Error && /document read failed: HTTP 404$/u.test(error.message)) return;
      throw error;
    }
  }

  /** Nothing waits for this answer once the Run ended, so no client may keep asking for it. A decision made meanwhile wins. */
  private async closeUnansweredApproval(iri: string, id: string, context: StoreContext): Promise<void> {
    const db = await this.getDb(context);
    const { status, expiresAt } = approvalResource.columns;
    await updateConditionalResource<void>({
      iri, fetch: this.runDocumentFetch(context), columns: approvalResource.columns, explicitColumnsOnly: true,
      serialize: values => db.insert(approvalResource).values({ id, ...values }).toSPARQL().query,
      update: quads => {
        const current = resourceLiteral(quads, iri, status.options.predicate!);
        if (current !== 'pending' && current !== 'handling') return { result: undefined };
        const deadline = Date.parse(resourceLiteral(quads, iri, expiresAt.options.predicate!) ?? '');
        const now = Date.now();
        return { result: undefined, values: { status: deadline <= now ? 'expired' : 'cancelled', resolvedAt: new Date(now) } };
      },
    });
  }

  private isTerminalSessionStatus(status: string | undefined): boolean {
    return status === 'completed' || status === 'error' || status === 'archived';
  }

  /** A Stop applies only to the accepted attempt recorded in the same Pod Run document. */
  public async isProjectedRunCancellationRequested(
    runId: string,
    scope: RunProjectionScope & { attemptId: string },
    context: StoreContext,
    signal?: AbortSignal,
  ): Promise<boolean> {
    signal?.throwIfAborted();
    if (!isRunResourceId(runId) || !validProjectionLabel(scope.attemptId)) {
      throw new Error('Invalid Run cancellation binding');
    }
    await this.assertProjectionScope(scope, context);
    const db = await this.getDb(context);
    signal?.throwIfAborted();
    const iri = this.resolveDataResource(runId, context);
    return updateConditionalResource({
      iri, fetch: this.runDocumentFetch(context, signal), columns: Run.columns,
      serialize: values => db.insert(Run).values({ id: runId, ...values }).toSPARQL().query,
      update: (quads, readInline) => {
        const marker = readRunProjectionMarker(readInline('metadata', RUN_PROJECTION_METADATA));
        if (marker?.deviceId !== scope.deviceId || marker.attemptId !== scope.attemptId) return { result: false };
        const state = this.readRunDocumentState(quads, iri, 0);
        return {
          result: state.cancelRequestedAt !== undefined && state.status !== 'completed' && state.status !== 'failed',
        };
      },
    });
  }

  private async assertProjectionScope(scope: RunProjectionScope, context: StoreContext): Promise<void> {
    if (!validProjectionLabel(scope.deviceId)) throw new Error('Invalid Run projection device');
    await this.assertProjectionPodOwner(scope, context);
  }

  private async assertProjectionPodOwner(scope: Pick<RunProjectionScope, 'webId' | 'podIri'>, context: StoreContext): Promise<void> {
    const auth = context.auth as AuthContext | undefined;
    const owner = auth?.type === 'solid' ? auth.webId : context._cachedWebId;
    const root = normalizeVerifiedPodRoot(await this.getPodBaseUrl(context));
    if (owner !== scope.webId || root !== normalizeVerifiedPodRoot(scope.podIri)) {
      throw new Error('Run projection authority does not match the Pod context');
    }
  }

  /**
   * Require the exact canonical Approval resource IRI under this Pod's
   * `/.data/approvals/` root. Rejecting non-canonical fragments prevents a
   * registered binding from smuggling another resource's identity into the Run.
   */
  private assertCanonicalApprovalIri(iri: string, context: StoreContext): void {
    const podBase = this.ensurePodBaseUrlCache(context);
    if (!podBase) throw new Error('Authoritative Pod storage binding unavailable');
    const prefix = `${podBase.replace(/\/$/, '')}/.data/approvals/`;
    if (!iri.startsWith(prefix)) throw new Error('Approval must belong to the current Pod');
    let parsed: URL;
    try {
      parsed = new URL(iri);
    } catch {
      throw new Error('Approval must be a canonical Pod resource IRI');
    }
    const fragment = parsed.hash.slice(1);
    if (parsed.hash !== `#${fragment}` || !fragment || fragment.includes('/') || fragment.includes('#') ||
        parsed.pathname.includes('/../') || parsed.pathname.includes('/./') || /%2f|%5c/iu.test(parsed.pathname)) {
      throw new Error('Approval must be a canonical Pod resource IRI');
    }
    if (parsed.href !== iri) throw new Error('Approval must be a canonical Pod resource IRI');
  }

  private async updateRunDocument(
    run: RunRecordData,
    context: StoreContext,
    guard?: (current: PersistedRunState) => boolean,
    prepare?: (base: RunRecordData, current: PersistedRunState) => RunRecordData,
  ): Promise<RunRecordData | undefined> {
    const db = await this.getDb(context);
    const iri = this.resolveDataResource(run.id, context);
    return updateConditionalResource<RunRecordData | undefined>({
      iri, fetch: this.runDocumentFetch(context), columns: Run.columns,
      serialize: values => db.insert(Run).values({ id: run.id, ...values }).toSPARQL().query,
      update: (quads, readInline) => {
        const current = this.readRunDocumentState(quads, iri, run.updatedAt, run.createdAt);
        const projected = readRunProjectionMarker(readInline('metadata', RUN_PROJECTION_METADATA));
        if (projected) {
          if (guard) return { result: undefined };
          const isCancellation = run.status === 'cancelled' || run.cancelRequestedAt !== undefined;
          const result = mergeRunCancellation({
            ...run, ...current, cancelRequestedAt: current.cancelRequestedAt ?? run.cancelRequestedAt,
            status: isCancellation ? run.status : current.status,
          }, current);
          if (!isCancellation) return { result };
          result.updatedAt = Math.max(current.updatedAt, run.updatedAt);
          return { result, explicitColumnsOnly: true, values: {
            status: result.status,
            cancelRequestedAt: this.timestampToIso(result.cancelRequestedAt),
            completedAt: this.timestampToIso(result.completedAt),
            leaseOwner: result.leaseOwner ?? null,
            leaseExpiresAt: this.timestampToIso(result.leaseExpiresAt),
            updatedAt: this.timestampToIso(result.updatedAt),
          } };
        }
        if (readPendingRunDelivery(readInline('metadata', RUN_PENDING_DELIVERY_METADATA))) {
          return { result: guard ? undefined : { ...run, ...current, prompt: undefined } };
        }
        if (guard && !guard(current)) return { result: undefined };
        const proposed = prepare ? prepare(run, current) : run;
        const result = mergeRunCancellation(proposed, current);
        return { result, values: this.runValues(result) };
      },
    });
  }

  private readRunDocumentState(
    quads: Parameters<typeof resourceLiteral>[0],
    iri: string,
    fallbackUpdatedAt: number,
    fallbackCreatedAt?: number,
  ): PersistedRunState & Pick<RunRecordData, 'startedAt'> {
    const scalar = (
      field:
        | 'status'
        | 'cancelRequestedAt'
        | 'startedAt'
        | 'completedAt'
        | 'updatedAt'
        | 'leaseOwner'
        | 'leaseExpiresAt'
        | 'heartbeatAt'
        | 'createdAt'
        | 'error',
    ) => resourceLiteral(quads, iri, Run.columns[field].options.predicate!);
    const status = scalar('status') as RunRecordData['status'] | undefined;
    if (!status || !Object.values(RunStatus).includes(status)) throw new Error('Run has invalid persisted status');
    const timestamp = (
      field: 'cancelRequestedAt' | 'startedAt' | 'completedAt' | 'updatedAt' | 'leaseExpiresAt' | 'heartbeatAt' | 'createdAt',
    ) => {
      const value = scalar(field);
      if (value === undefined) return undefined;
      const parsed = Date.parse(value) / 1000;
      if (!Number.isFinite(parsed)) throw new Error('Run has invalid persisted timestamp');
      return parsed;
    };
    return {
      status,
      cancelRequestedAt: timestamp('cancelRequestedAt'),
      startedAt: timestamp('startedAt'),
      completedAt: timestamp('completedAt'),
      updatedAt: timestamp('updatedAt') ?? fallbackUpdatedAt,
      leaseOwner: scalar('leaseOwner'),
      leaseExpiresAt: timestamp('leaseExpiresAt'),
      heartbeatAt: timestamp('heartbeatAt'),
      createdAt: timestamp('createdAt') ?? fallbackCreatedAt,
      error: scalar('error'),
    };
  }

  /**
   * Re-observe the Task's document inside each conditional Run update. Reading
   * once before the retry loop could assign an old response a newer sequence.
   * Only the execution host supplies an expected version, never a chat reply.
   */
  async syncWorkerSpecification(
    context: StoreContext, input: WorkerSpecificationInput, signal?: AbortSignal,
  ): Promise<WorkerSpecificationResult> {
    signal?.throwIfAborted();
    const { runId, taskId, deviceId, attemptId, specification } = input;
    const review = input.purpose === 'review';
    if (review && input.expected !== undefined) throw new Error('A reviewer cannot acknowledge a Worker specification');
    const expected = input.expected === undefined ? undefined : { ...input.expected };
    if (expected && (!specificationFields(expected) || expected.specification !== specification)) {
      throw new Error('Acknowledgement must name the selected specification');
    }
    assertCanonicalRunId(runId);
    if (!validProjectionLabel(attemptId) || !validProjectionLabel(deviceId)) throw new Error('Invalid worker receipt');
    const db = await this.getDb(context);
    const root = normalizeVerifiedPodRoot(await this.getPodBaseUrl(context));
    const task = this.resolveOwnedTaskDocument(taskId, root.slice(0, -1), context);
    const iri = this.resolveDataResource(runId, context);
    const fetch = this.runDocumentFetch(context, signal);
    const reconcile = (acknowledge: boolean) => updateConditionalResource<WorkerSpecificationResult>({
      iri, fetch, columns: Run.columns, explicitColumnsOnly: true,
      serialize: values => db.insert(Run).values({ id: runId, ...values }).toSPARQL().query,
      update: async (quads, readInline, matches) => {
        const marker = readRunProjectionMarker(readInline('metadata', RUN_PROJECTION_METADATA));
        const workspace = readRunRelation(quads, iri, Run.columns.workspace.options.predicate!);
        if (!marker || marker.deviceId !== deviceId || marker.attemptId !== attemptId
          || marker.specification !== specification || !workspace
          || readRunRelation(quads, iri, Run.columns.task.options.predicate!) !== task.iri
          || resourceLiteral(quads, iri, Run.columns.runner.options.predicate!) !== 'pi:pi') {
          throw new Error('The specification is not bound to this accepted Run attempt');
        }
        assertWorkerSpecificationLocation(specification, workspace, root);
        const state = this.readRunDocumentState(quads, iri, 0);
        if (state.cancelRequestedAt !== undefined || (isTerminalRunStatus(state.status)
          && !(review && state.status === RunStatus.COMPLETED))) {
          throw new Error('A stopped execution cannot act on the Worker specification');
        }
        const previous = specificationInDocument(quads, iri);
        if (previous && !matches({ ...previous })) throw new Error('Invalid specification terms in Run');
        // Authority lives on the Task. Re-read it on every CAS attempt and after an ACK.
        const committed = await this.loadCommittedTask(task.taskId, context, signal, { resolveThread: false });
        if (committed.specification !== specification || committed.workspace !== workspace
          || committed.runner !== 'pi:pi' || taskExecutionDevice(committed) !== deviceId
          || committed.metadata?.superseded === true
          || (committed.status !== TaskStatus.ACTIVE && committed.status !== TaskStatus.BLOCKED
            && !(review && committed.status === TaskStatus.COMPLETED))) {
          throw new Error('The committed Task no longer selects this specification and execution');
        }
        const body = await readBoundedRepresentation({ fetch }, specification, signal);
        if (body.status !== 'present' || !body.text.trim()) throw new Error('The complete versioned specification is unavailable');
        const observed = observeSpecification(previous, { specification, specEtag: body.etag });
        const changed = !sameSpecificationVersion(previous, observed);
        // A stale acknowledgement can discover the new target. Commit that
        // observation first, then refuse the acknowledgement outside the CAS.
        const version = acknowledge && expected && !changed && sameSpecificationVersion(expected, observed)
          ? acknowledgeSpecification(observed, expected) : observed;
        const acknowledged = isSpecificationAcknowledged(version);
        return {
          result: { version, acknowledged, content: body.text },
          ...(changed || (acknowledged && !isSpecificationAcknowledged(previous)) ? { values: { ...version } } : {}),
        };
      },
    });
    const initial = await reconcile(expected !== undefined);
    signal?.throwIfAborted();
    if (!expected) return initial;
    // If-Match guards the Run, not the separate Task or specification. Confirm
    // the observed target again after a positive ACK without granting another.
    const result = initial.acknowledged && sameSpecificationVersion(initial.version, expected)
      ? await reconcile(false) : initial;
    signal?.throwIfAborted();
    if (!result.acknowledged || !sameSpecificationVersion(result.version, expected)) {
      throw new Error('Read and acknowledge the current specification version before continuing');
    }
    return result;
  }

  private runDocumentFetch(context: StoreContext, signal?: AbortSignal): typeof fetch {
    const authenticatedFetch = context._cachedFetch as typeof fetch | undefined;
    if (!authenticatedFetch) throw new Error('Run conditional writes require authenticated Pod access');
    if (!signal) return authenticatedFetch;
    return async (resource, init) => {
      // A document reader may retry a failed request. Do not start another
      // authenticated fetch after the caller has cancelled the whole read.
      signal.throwIfAborted();
      return authenticatedFetch(resource, {
        ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
      });
    };
  }

  private runValues(run: RunRecordData): Record<string, unknown> {
    const metadata = run.metadata ? { ...run.metadata } : undefined;
    if (metadata) {
      delete metadata[RUN_PROJECTION_METADATA];
      delete metadata[RUN_PENDING_DELIVERY_METADATA];
      delete metadata[RUN_APPROVAL_DELIVERY_METADATA];
    }
    return {
      task: run.task || null,
      delivery: run.delivery || null,
      trigger: run.trigger || null,
      input: run.input || null,
      thread: run.thread,
      workspace: run.workspace,
      status: run.status,
      runner: run.runner || null,
      prompt: run.prompt || null,
      externalRunId: run.externalRunId || null,
      leaseOwner: run.leaseOwner || null,
      leaseExpiresAt: this.timestampToIso(run.leaseExpiresAt),
      heartbeatAt: this.timestampToIso(run.heartbeatAt),
      cancelRequestedAt: this.timestampToIso(run.cancelRequestedAt),
      error: run.error || null,
      metadata: this.jsonObjectOrNull(metadata),
      createdAt: this.timestampToIso(run.createdAt) ?? new Date().toISOString(),
      startedAt: this.timestampToIso(run.startedAt),
      completedAt: this.timestampToIso(run.completedAt),
      updatedAt: this.timestampToIso(run.updatedAt) ?? new Date().toISOString(),
    };
  }

  async loadRun(id: string, context: StoreContext): Promise<RunRecordData> {
    const db = await this.getDb(context);
    await this.invalidateInlineCache(db);
    const record = await db.findById(Run, id) as RunRecord | null;
    if (!record) {
      throw new Error(`Run not found: ${id}`);
    }
    return this.runRecordToData(record, context);
  }

  /**
   * Read the Run as currently committed on the Pod, for an admission decision.
   *
   * The cached database can answer an exact read from a resource body it saw
   * before a later write, which would let a Run admit itself on a stale
   * projection. One fresh drizzle-solid binding over the same already validated
   * owner, root and authenticated fetch performs the exact read against the Pod.
   * It never opens a database, exchanges credentials or writes, and is used only
   * for admission; general Run history keeps using {@link loadRun}.
   */
  async loadCommittedRun(id: string, context: StoreContext): Promise<RunRecordData> {
    const exactDb = await this.openCommittedReadDb(context);
    const record = await exactDb.findById(Run, id) as RunRecord | null;
    if (!record) {
      throw new Error(`Run not found: ${id}`);
    }
    return this.runRecordToData(record, context);
  }

  private async openCommittedReadDb(context: StoreContext, signal?: AbortSignal): Promise<ReturnType<typeof drizzle>> {
    // Validate the cached binding first: it proves the context still names the
    // Pod, owner and credential this store is allowed to read.
    const db = await this.getDb(context);
    const owner = this.getWebId(context) ?? this.readWebIdFromDatabase(db);
    const root = this.ensurePodBaseUrlCache(context, db);
    if (!owner || !root || !this.getCachedFetch(context)) {
      throw new Error('Authoritative Pod storage binding unavailable');
    }
    const fetch = this.runDocumentFetch(context, signal);
    return drizzle(
      { fetch, info: { webId: owner, isLoggedIn: true } } as any,
      { podUrl: root, schema },
    );
  }

  async listRuns(options: RunListOptions, context: StoreContext): Promise<RunRecordData[]> {
    const db = await this.getDb(context);
    await this.invalidateInlineCache(db);
    const conditions = [];
    if (options.task) {
      conditions.push(eq(Run.task, options.task));
    }
    if (options.thread) {
      conditions.push(eq(Run.thread, options.thread));
    }
    if (options.workspace) {
      conditions.push(eq(Run.workspace, options.workspace));
    }
    if (options.status) {
      conditions.push(eq(Run.status, options.status));
    }

    const query = db.select().from(Run);
    const records = conditions.length > 0
      ? await query.where(and(...conditions)) as RunRecord[]
      : await query as RunRecord[];

    const runs = records.map((record) => this.runRecordToData(record, context));

    return runs
      .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
      .slice(0, options.limit ?? runs.length);
  }

  /** Read the existing exact Run ownership marker before allowing a legacy continuation. */
  public async hasLocalRunForThread(thread: ThreadRef, context: StoreContext): Promise<boolean> {
    const relative = getThreadIdFromRef(thread);
    if (!isBaseRelativeThreadResourceId(relative)) return false;
    await this.getDb(context);
    const absolute = this.resolveDataResource(relative, context);
    if (thread.thread_id !== relative && thread.thread_id !== absolute) return false;
    const runs = await this.listRuns({ thread: absolute }, context);
    return runs.some(run => run.deliveryState !== undefined);
  }

  async getPodBaseUrl(context: StoreContext): Promise<string> {
    const db = await this.getDb(context);
    const root = this.ensurePodBaseUrlCache(context, db);
    if (!root) throw new Error('Authoritative Pod storage binding unavailable');
    return root;
  }

  async appendRunStep(event: RunStepRecordData, context: StoreContext): Promise<void> {
    const db = await this.getDb(context);
    if (!isRunResourceId(event.runId)) {
      throw new Error(`RunStep runId must be a complete Run resource id: ${event.runId}`);
    }
    event.id = buildRunStepResourceId(event);
    // Relations are opaque base-relative ids; the ORM resolves them against this Pod's configured
    // storage when it serializes. An explicit absolute relation is only acceptable when it is the
    // current Run in this Pod: a relation that points at another Pod is rejected, never rebound.
    const expectedRunId = event.runId;
    if (event.run) {
      const currentRunIri = this.resolveDataResource(expectedRunId, context);
      const matches = /^https?:\/\//.test(event.run)
        ? event.run === currentRunIri
        : event.run === expectedRunId;
      if (!matches) {
        throw new Error('RunStep run relation does not match the current Pod Run');
      }
    }
    const run = event.run || expectedRunId;

    await db.insert(RunStep).values({
      id: event.id,
      stepType: event.type,
      run,
      message: event.message || null,
      payload: this.jsonObjectOrNull(event.data),
      createdAt: this.timestampToIso(event.createdAt) ?? new Date().toISOString(),
    });
  }

  async loadRunSteps(runId: string, context: StoreContext): Promise<RunStepRecordData[]> {
    const db = await this.getDb(context);
    if (!isRunResourceId(runId)) {
      throw new Error(`loadRunSteps requires a base-relative Run id: ${runId}`);
    }

    // Opaque base-relative id; the ORM resolves it against this Pod's configured storage.
    const records = await db.select().from(RunStep).where(eq(RunStep.run, runId)) as RunStepRecord[];
    return records
      .map((record) => this.runStepRecordToData(record, context))
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  async claimRun(input: {
    runId: string;
    leaseOwner: string;
    leaseExpiresAt: number;
    now: number;
  }, context: StoreContext): Promise<RunRecordData | undefined> {
    const run = await this.loadRun(input.runId, context);
    if (!canClaimRun(run, input)) {
      return undefined;
    }
    run.leaseOwner = input.leaseOwner;
    run.leaseExpiresAt = input.leaseExpiresAt;
    run.heartbeatAt = input.now;
    run.updatedAt = input.now;
    return this.updateRunDocument(run, context, current => {
      if (!canClaimRun(current, input)) return false;
      run.status = current.status;
      return true;
    });
  }

  async renewRunLease(input: {
    runId: string;
    leaseOwner: string;
    leaseExpiresAt: number;
    now: number;
  }, context: StoreContext): Promise<RunRecordData | undefined> {
    const db = await this.getDb(context);
    const run = await this.loadRun(input.runId, context);
    if (
      run.status !== RunStatus.RUNNING
      || run.cancelRequestedAt !== undefined
      || run.leaseOwner !== input.leaseOwner
    ) {
      return undefined;
    }
    run.heartbeatAt = input.now;
    run.leaseExpiresAt = input.leaseExpiresAt;
    run.updatedAt = input.now;
    const updated = await this.updateRunDocument(run, context, current => (
      current.status === RunStatus.RUNNING
      && current.cancelRequestedAt === undefined
      && current.leaseOwner === input.leaseOwner
    ));
    if (updated) {
      await this.invalidateInlineCache(db);
    }
    return updated;
  }

  async recoverStaleRun(input: {
    runId: string;
    now: number;
    fallbackStaleTimeoutSeconds: number;
    errorMessage: string;
  }, context: StoreContext): Promise<RunRecordData | undefined> {
    const db = await this.getDb(context);
    await this.invalidateInlineCache(db);
    const run = await this.loadRun(input.runId, context);
    const updated = await this.updateRunDocument(
      run,
      context,
      (current) => (
        current.status === RunStatus.RUNNING
        && isRunStaleAt({
          status: current.status,
          leaseExpiresAt: current.leaseExpiresAt,
          heartbeatAt: current.heartbeatAt,
          updatedAt: current.updatedAt,
          startedAt: current.startedAt,
          createdAt: current.createdAt ?? run.createdAt,
        }, input.now, input.fallbackStaleTimeoutSeconds)
      ),
      (base, current) => {
        const terminalStatus = current.cancelRequestedAt !== undefined
          ? RunStatus.CANCELLED
          : RunStatus.FAILED;
        return {
          ...base,
          status: terminalStatus,
          cancelRequestedAt: current.cancelRequestedAt,
          completedAt: input.now,
          updatedAt: input.now,
          heartbeatAt: current.heartbeatAt ?? base.heartbeatAt,
          startedAt: current.startedAt ?? base.startedAt,
          createdAt: current.createdAt ?? base.createdAt,
          leaseOwner: undefined,
          leaseExpiresAt: undefined,
          error: terminalStatus === RunStatus.FAILED ? input.errorMessage : current.error,
          metadata: {
            ...(base.metadata ?? {}),
            watchdogRecovered: true,
            watchdogRecoveredAt: input.now,
          },
        };
      },
    );
    if (updated) {
      await this.invalidateInlineCache(db);
    }
    return updated;
  }

  async startClaimedRun(
    input: RunStartInput,
    context: StoreContext,
  ): Promise<RunRecordData | undefined> {
    if (!Number.isSafeInteger(input.now)) return undefined;
    const run = await this.loadCommittedRun(input.runId, context);
    const db = await this.getDb(context);
    const iri = this.resolveDataResource(run.id, context);
    return updateConditionalResource<RunRecordData | undefined>({
      iri,
      columns: Run.columns,
      fetch: this.runDocumentFetch(context),
      explicitColumnsOnly: true,
      serialize: values => db.insert(Run).values({ id: run.id, ...values }).toSPARQL().query,
      update: (quads, readInline) => {
        const now = Math.max(input.now, nowTimestamp());
        const current = this.readRunDocumentState(quads, iri, now);
        if (readRunProjectionMarker(readInline('metadata', RUN_PROJECTION_METADATA)) ||
            readPendingRunDelivery(readInline('metadata', RUN_PENDING_DELIVERY_METADATA)) ||
            !canStartClaimedRun(current, { ...input, now })) return { result: undefined };
        const updatedAt = Math.max(now, current.updatedAt);
        return {
          result: { ...run, ...current, status: RunStatus.RUNNING, startedAt: now, updatedAt,
            ...(input.acquireUntil === undefined ? {} : {
              leaseOwner: input.leaseOwner, leaseExpiresAt: input.acquireUntil, heartbeatAt: now,
            }),
          },
          values: {
            status: RunStatus.RUNNING,
            startedAt: new Date(now * 1000),
            updatedAt: new Date(updatedAt * 1000),
            ...(input.acquireUntil === undefined ? {} : {
              leaseOwner: input.leaseOwner, leaseExpiresAt: new Date(input.acquireUntil * 1000),
              heartbeatAt: new Date(now * 1000),
            }),
          },
        };
      },
    });
  }

  async claimClientToolContinuation(
    input: {
      threadRef: ThreadRef;
      itemId: string;
      claimId: string;
      leaseExpiresAt: number;
      now: number;
    },
    context: StoreContext,
  ): Promise<ClientToolContinuationClaim | undefined> {
    const item = await this.loadItem(input.threadRef, input.itemId, context);
    if (item.type !== 'client_tool_call' || item.status !== 'pending') {
      return undefined;
    }
    const runId = item.metadata?.runId;
    if (typeof runId !== 'string') {
      return undefined;
    }
    const run = await this.loadRun(runId, context);
    const waitingTool = run.metadata?.waitingTool;
    if (
      run.status !== RunStatus.WAITING_INPUT
      || run.cancelRequestedAt !== undefined
      || (run.leaseOwner && run.leaseExpiresAt && run.leaseExpiresAt > input.now)
      || typeof waitingTool !== 'object'
      || (waitingTool as { itemId?: unknown }).itemId !== item.id
    ) {
      return undefined;
    }
    const updated = await this.updateRunDocument({ ...run,
      leaseOwner: input.claimId, leaseExpiresAt: input.leaseExpiresAt,
      heartbeatAt: input.now, updatedAt: input.now,
    }, context, current => current.cancelRequestedAt === undefined && current.status === RunStatus.WAITING_INPUT
      && current.updatedAt === run.updatedAt && current.leaseOwner === run.leaseOwner);
    if (!updated) {
      return undefined;
    }
    return {
      claimId: input.claimId,
      threadRef: input.threadRef,
      item,
      run: updated,
    };
  }

  async releaseClientToolContinuation(
    claim: ClientToolContinuationClaim,
    now: number,
    context: StoreContext,
  ): Promise<boolean> {
    const released = await this.updateRunDocument({ ...claim.run,
      status: RunStatus.WAITING_INPUT, leaseOwner: undefined, leaseExpiresAt: undefined,
      heartbeatAt: now, completedAt: undefined, updatedAt: now,
    }, context, current => current.cancelRequestedAt === undefined && current.status !== RunStatus.CANCELLED
      && current.leaseOwner === claim.claimId);
    if (!released) {
      return false;
    }
    await this.saveItem(claim.threadRef, {
      ...claim.item,
      status: 'pending',
      output: undefined,
    }, context);
    return true;
  }

  // =========================================================================
  // Task Operations
  // =========================================================================

  private sameApprovalThread(db: ReturnType<typeof drizzle>, left: string | null | undefined, right: string | null | undefined): boolean {
    if (!left || !right) return left === right;
    // Linked RDF reads contain IRIs; callers retain resource IDs. Resolve both through
    // the shared resource and this database's verified storage binding, preserving foreign IRIs.
    return Thread.buildIriForDatabase(db, left) === Thread.buildIriForDatabase(db, right);
  }

  async writeTaskApproval(approval: ApprovalInsert, context: StoreContext): Promise<string> {
    const db = await this.getDb(context);
    const podBase = this.ensurePodBaseUrlCache(context)?.replace(/\/$/, '');
    if (!podBase || !approval.target.startsWith(`${podBase}/`)) throw new Error('Approval target must belong to the current Pod');
    const existing = await db.findById(approvalResource, approval.id!);
    if (existing && (!this.sameApprovalThread(db, existing.thread, approval.thread) || existing.toolCallId !== approval.toolCallId || existing.assignedTo !== approval.assignedTo || existing.session !== approval.session || existing.target !== approval.target || existing.action !== approval.action)) throw new Error('Approval checkpoint identity mismatch');
    if (!existing) await db.insert(approvalResource).values(approval);
    return db.resolveRowIri(approvalResource, approval);
  }

  async saveRunApprovalSession(session: SessionInsert, context: StoreContext): Promise<string> {
    const db = await this.getDb(context);
    const existing = await db.findById(sessionResource, session.id!);
    if (existing) {
      if (existing.owner !== session.owner || !this.sameApprovalThread(db, existing.thread, session.thread)) throw new Error('Approval session identity mismatch');
      const iri = db.resolveRowIri(sessionResource, session);
      await updateConditionalResource({
        iri, fetch: this.runDocumentFetch(context), columns: sessionResource.columns,
        serialize: values => db.insert(sessionResource).values({ id: session.id, ...values }).toSPARQL().query,
        update: quads => {
          const status = resourceLiteral(quads, iri, sessionResource.columns.status.options.predicate!);
          // A stale start/pause cannot reopen the Session of a terminal Run.
          if (status === 'completed' || (status === 'error' && session.status !== 'completed')) return { result: undefined };
          const { id: _id, ...values } = session;
          return { result: undefined, values };
        },
      });
    } else {
      await db.insert(sessionResource).values(session);
    }
    return db.resolveRowIri(sessionResource, session);
  }

  private belongsToTaskApprovalPod(iri: string, context: StoreContext): boolean {
    const podBase = this.ensurePodBaseUrlCache(context);
    return Boolean(podBase && iri.startsWith(`${podBase.replace(/\/$/, '')}/.data/approvals/`));
  }

  async readTaskApproval(iri: string, context: StoreContext): Promise<ApprovalRow | null> {
    const db = await this.getDb(context);
    if (!this.belongsToTaskApprovalPod(iri, context)) {
      throw new Error('Approval must belong to the current Pod');
    }
    const approval = await db.findByIri(approvalResource, iri) as ApprovalRow | null;
    return approval ? { ...approval, thread: this.toResourceRelation(Thread, approval.thread, context) ?? approval.thread } : null;
  }

  // =========================================================================
  // Run Approval Delivery Operations
  // =========================================================================

  private async publishPendingRunApproval(
    runId: string, scope: RunApprovalAttemptScope, approval: LocalPendingApproval,
    context: StoreContext, signal: AbortSignal, executor: 'pi' | 'acp',
  ): Promise<void> {
    if (!isRunResourceId(runId) || !isRunApprovalLabel(approval.approvalId)) {
      throw new Error('Invalid Run approval binding');
    }
    const state = await this.updateRunApprovalDelivery({
      runId, scope, context, signal, readOnly: true, mutate: state => ({ result: state }),
    });
    if (state.delivery && Object.prototype.hasOwnProperty.call(state.delivery.bindings, approval.approvalId)) return;

    const runCreatedAt = new Date(state.runCreatedAt ?? NaN);
    const createdAt = new Date(approval.createdAt);
    const expiresAt = new Date(approval.expiresAt);
    if (!Number.isFinite(runCreatedAt.getTime()) || !(expiresAt > createdAt)) {
      throw new Error('Invalid Run approval timestamps');
    }
    // Create the same resources after a lost response, even across a UTC date boundary.
    const sessionKey = createHash('sha256').update(JSON.stringify([runId, scope.attemptId])).digest('hex');
    const approvalKey = createHash('sha256').update(JSON.stringify([sessionKey, approval.approvalId])).digest('hex');
    signal.throwIfAborted();
    const session = await this.saveRunApprovalSession({
      id: sessionResource.buildId({ id: `run_${sessionKey.slice(0, 32)}`, createdAt: runCreatedAt }),
      owner: scope.webId, thread: state.runThread, tool: executor, status: 'paused',
      createdAt: runCreatedAt, updatedAt: createdAt,
    }, context);
    signal.throwIfAborted();
    const iri = await this.writeTaskApproval({
      id: approvalResource.buildId({ id: `approval_${approvalKey.slice(0, 32)}`, createdAt }),
      session, thread: state.runThread, toolCallId: approval.approvalId, toolName: 'request_approval',
      target: approval.target, action: approval.action, risk: approval.risk, context: approval.description,
      assignedTo: scope.webId, status: 'pending', createdAt, expiresAt,
    }, context);
    await this.registerRunApprovalBinding({ runId, scope, approval: iri, approvalId: approval.approvalId }, context, signal);
    if (this.onApprovalPending) {
      void Promise.resolve(this.onApprovalPending({
        webId: scope.webId,
        runId,
        approvalIri: iri,
        threadId: state.runThread,
        approval,
      })).catch((err) => {
        this.logger.debug(`Pending approval notification hook failed: ${String(err)}`);
      });
    }
  }

  /**
   * Bind one native approval id to its exact, already persisted Approval IRI
   * for this accepted Run attempt.
   *
   * Authorization is the same verified owner/Pod/device assertion as the Run
   * projection, plus the accepted projection marker read from the same Run
   * document. The Approval itself must be in this Pod, on the Run's Thread and
   * assigned to this verified owner. Only the scoped reference is published in
   * Run metadata; the Approval model stays authoritative for the decision.
   */
  public async registerRunApprovalBinding(input: {
    runId: string;
    approval: string;
    approvalId: string;
    scope: RunApprovalAttemptScope;
  }, context: StoreContext, signal?: AbortSignal): Promise<{ approval: string; approvalId: string }> {
    signal?.throwIfAborted();
    if (!isRunResourceId(input.runId) || !isRunApprovalLabel(input.approvalId)) {
      throw new Error('Invalid Run approval binding');
    }
    // Authority first: never read Pod data on behalf of a scope that does not
    // match the verified context.
    await this.assertProjectionScope(input.scope, context);
    signal?.throwIfAborted();
    this.assertCanonicalApprovalIri(input.approval, context);
    const row = await this.readTaskApproval(input.approval, context);
    if (!row) throw new Error('Approval was not found in the current Pod');
    const authority = runApprovalAuthorityProblem(row, input.scope.webId);
    if (authority) throw new Error(authority);
    const db = await this.getDb(context);
    const thread = row.thread;
    if (!thread) throw new Error('Approval has no Thread');
    return this.updateRunApprovalDelivery({
      runId: input.runId, scope: input.scope, context, signal,
      mutate: state => {
        if (!this.sameApprovalThread(db, thread, state.runThread)) {
          throw new Error('Approval does not belong to the Run Thread');
        }
        const current = state.delivery ?? createRunApprovalDeliveryMarker(input.scope.deviceId, input.scope.attemptId);
        const bound = withRunApprovalBinding(current, input.approvalId, input.approval);
        return {
          result: { approval: input.approval, approvalId: input.approvalId },
          marker: bound.changed ? bound.marker : undefined,
        };
      },
    });
  }

  /** Decided, not-yet-receipted approvals bound to one accepted Run attempt. */
  public async listRunApprovalDecisions(
    runId: string,
    scope: RunApprovalAttemptScope,
    context: StoreContext,
    signal?: AbortSignal,
  ): Promise<RunApprovedApproval[]> {
    if (!isRunResourceId(runId)) throw new Error('Invalid Run approval binding');
    const { delivery, runThread } = await this.updateRunApprovalDelivery({
      runId, scope, context, signal,
      mutate: state => ({ result: state }),
      readOnly: true,
    });
    if (!delivery) return [];
    const db = await this.getDb(context);
    const now = Date.now();
    const decided: RunApprovedApproval[] = [];
    for (const [approvalId, approval] of Object.entries(delivery.bindings)) {
      signal?.throwIfAborted();
      // Any stable receipt (delivered, duplicate or closed) ends re-delivery.
      if (delivery.receipts[approvalId]) continue;
      const row = await this.readTaskApproval(approval, context);
      signal?.throwIfAborted();
      if (!row) continue;
      if (!row.thread || !this.sameApprovalThread(db, row.thread, runThread)) continue;
      if (runApprovalAuthorityProblem(row, scope.webId)) continue;
      const decision = readRunApprovalDecision(row, now);
      if (decision) decided.push({ approvalId, attemptId: scope.attemptId, decision });
    }
    return decided;
  }

  /**
   * Persist the first delivery receipt for this exact attempt. A replayed
   * acknowledgement never replaces the stable winner; `duplicate` is a
   * successful delivery and therefore also ends feed re-delivery.
   */
  public async writeRunApprovalReceipt(
    runId: string,
    scope: RunApprovalAttemptScope,
    receipt: RunApprovalReceipt,
    context: StoreContext,
    signal?: AbortSignal,
  ): Promise<RunApprovalReceiptRecord> {
    if (!isRunResourceId(runId) || receipt.attemptId !== scope.attemptId) {
      throw new Error('Approval receipt is bound to another execution attempt');
    }
    return this.updateRunApprovalDelivery({
      runId, scope, context, signal,
      mutate: state => {
        if (!state.delivery) throw new Error('Run has no Approval delivery binding for this attempt');
        const recorded = withRunApprovalReceipt(state.delivery, receipt);
        if (!recorded.changed) return { result: state.delivery.receipts[receipt.approvalId]! };
        return { result: recorded.marker.receipts[receipt.approvalId]!, marker: recorded.marker };
      },
    });
  }

  /**
   * Publish and reconcile approvals scoped to the Run's accepted attempt.
   */
  public createRunApprovalSource(input: {
    runId: string;
    scope: RunApprovalAttemptScope;
    executor?: 'pi' | 'acp';
  }, context: StoreContext): RunApprovalSource {
    const { runId, scope, executor = 'pi' } = input;
    return {
      publishPending: (approval, signal) => this.publishPendingRunApproval(runId, scope, approval, context, signal, executor),
      feed: {
        listDecided: async (attemptId, signal) => {
          if (attemptId !== scope.attemptId) throw new Error('Approval feed is bound to another execution attempt');
          return this.listRunApprovalDecisions(runId, scope, context, signal);
        },
      },
      receipts: {
        writeDeliveryReceipt: async (receipt, signal) => {
          await this.writeRunApprovalReceipt(runId, scope, receipt, context, signal);
        },
      },
    };
  }

  /**
   * Run a read or one same-document conditional patch of the attempt-bound
   * approval delivery marker. The accepted Run projection marker and this
   * marker must name the same device and attempt; a replacement attempt never
   * inherits the previous attempt's bindings or receipts.
   */
  private async updateRunApprovalDelivery<T>(input: {
    runId: string;
    scope: RunApprovalAttemptScope;
    context: StoreContext;
    mutate: (state: RunApprovalDeliveryState) => { result: T; marker?: RunApprovalDeliveryMarker };
    readOnly?: boolean;
    signal?: AbortSignal;
  }): Promise<T> {
    const { signal } = input;
    signal?.throwIfAborted();
    await this.assertProjectionScope(input.scope, input.context);
    if (!isRunApprovalLabel(input.scope.attemptId)) throw new Error('Invalid Run approval delivery attempt');
    const db = await this.getDb(input.context);
    signal?.throwIfAborted();
    const iri = this.resolveDataResource(input.runId, input.context);
    return updateConditionalResource<T>({
      iri, columns: Run.columns, fetch: this.runDocumentFetch(input.context, signal),
      serialize: values => db.insert(Run).values({ id: input.runId, ...values }).toSPARQL().query,
      update: (quads, readInline) => {
        const projection = readRunProjectionMarker(readInline('metadata', RUN_PROJECTION_METADATA));
        if (!projection) throw new Error('Run is not bound to an accepted local execution');
        if (projection.deviceId !== input.scope.deviceId || projection.attemptId !== input.scope.attemptId) {
          throw new Error('Run approval delivery is bound to another execution attempt');
        }
        const stored = readRunApprovalDeliveryMarker(readInline('metadata', RUN_APPROVAL_DELIVERY_METADATA));
        // A replacement attempt starts from an empty binding/receipt set. The
        // accepted projection marker is the authority on which attempt is
        // current, so an older marker is ignored instead of inherited.
        const delivery = stored && stored.deviceId === projection.deviceId && stored.attemptId === projection.attemptId
          ? stored
          : undefined;
        const runThread = readRunRelation(quads, iri, Run.columns.thread.options.predicate!);
        if (!runThread) throw new Error('Run has no Thread');
        const runCreatedAt = resourceLiteral(quads, iri, Run.columns.createdAt.options.predicate!);
        const mutated = input.mutate({ delivery, runThread, runCreatedAt });
        if (input.readOnly || !mutated.marker) return { result: mutated.result };
        return {
          result: mutated.result,
          inline: { column: 'metadata', key: RUN_APPROVAL_DELIVERY_METADATA, value: mutated.marker },
        };
      },
    });
  }

  /** Resolve an already accepted Worker and atomically admit the body digest under the current controller. */
  async admitSuperAgentWorkerMessage(
    input: SupervisorWorkerMessageInput,
    context: StoreContext,
  ): Promise<Extract<LocalWorkerMessageRequest, { operation: 'send' }>> {
    assertCanonicalRunId(input.runId);
    const run = await this.loadCommittedRun(input.runId, context);
    if (run.id !== input.runId || run.deliveryState !== 'accepted' ||
        !run.task || !run.executionDeviceId || !run.executionAttemptId ||
        run.status === RunStatus.QUEUED || isTerminalProjection(run.status)) {
      throw new Error('Worker Run is unavailable for coordination');
    }
    const task = await this.loadCommittedTask(run.task, context);
    const db = await this.getDb(context);
    const parent = task.metadata?.parentTaskId;
    const thread = task.metadata?.parentThreadId;
    if (task.metadata?.agentRole !== 'worker' || typeof parent !== 'string' || typeof thread !== 'string' ||
        !this.sameLinkedResourceRef(db, Task, parent, input.parentTaskId, context, true) ||
        !this.sameLinkedResourceRef(db, Thread, thread, input.parentThreadId, context)) {
      throw new Error('Worker Run is outside the SuperAgent parent scope');
    }
    const target = {
      runId: run.id, targetDeviceId: run.executionDeviceId, attemptId: run.executionAttemptId, messageId: input.messageId,
    };
    const request = parseLocalWorkerMessageRequest({
      ...target, operation: 'send', parentTaskId: input.parentTaskId, parentThreadId: input.parentThreadId,
      actionId: workerMessageActionId(target), digest: workerMessageTextDigest(input.text), text: input.text,
    });
    if (request.operation !== 'send') throw new Error('Invalid Worker message action');
    const result = await this.applySuperAgentControl({
      taskId: input.parentTaskId, threadId: input.parentThreadId,
      operation: {
        type: 'admit', action: 'message', from: input.from, actionId: request.actionId, digest: request.digest,
        message: { ...target, senderRunId: input.senderRunId },
        ...(input.capabilityDigest ? { capabilityDigest: input.capabilityDigest } : {}),
        ...(input.reviewerRunId ? { reviewerScope: {
          reviewer: createHash('sha256').update(input.reviewerRunId).digest('hex'),
          target: createHash('sha256').update(run.id).digest('hex'),
        } } : {}),
      },
    }, context);
    if (result.status !== 'admitted' && result.status !== 'duplicate') {
      throw new Error('Worker message was not admitted by the current SuperAgent');
    }
    return request;
  }

  /**
   * Keep the runtime command journal in its own Delivery record. A stale Task
   * save can replace the Task metadata, but cannot replace this record.
   */
  async applySuperAgentControl(input: SupervisorControlInput, context: StoreContext): Promise<SupervisorControlResult> {
    const db = await this.openCommittedReadDb(context);
    const podBase = this.ensurePodBaseUrlCache(context, db)?.replace(/\/$/, '');
    if (!podBase) throw new Error('Authoritative Pod storage binding unavailable');
    const { taskId, iri: taskIri } = this.resolveOwnedTaskDocument(input.taskId, podBase, context);
    const threadId = this.toResourceRelation(Thread, input.threadId, context);
    if (!threadId || !isBaseRelativeThreadResourceId(threadId)) throw new Error('Invalid SuperAgent parent Thread');
    const threadIri = Thread.buildIriForDatabase(db, threadId);
    const [parentTask, parentThread] = await Promise.all([
      db.findById(Task, taskId) as Promise<TaskRecord | null>,
      db.findByIri(Thread, threadIri) as Promise<ThreadRecord | null>,
    ]);
    if (!parentTask || !parentThread ||
        !this.sameLinkedResourceRef(db, Task, parentThread.parent, taskIri, context, true)) {
      if (input.operation.type === 'read') return { status: 'current' };
      throw new Error('SuperAgent parent Thread does not belong to the Task');
    }
    const createdAt = this.timestampToIso(this.isoToTimestamp(parentTask.createdAt));
    if (!createdAt) throw new Error('SuperAgent parent Task has no creation timestamp');

    const relation = { kind: DeliveryKind.RUNTIME_INTENT, task: taskIri, thread: threadIri };
    const key = createHash('sha256').update(JSON.stringify(['superagent-control-v1', taskIri, threadIri])).digest('hex');
    const id = deliveryResource.buildId({ id: key, thread: threadIri, createdAt });
    const iri = deliveryResource.buildIriForDatabase(db, id);
    const fetch = this.runDocumentFetch(context);
    const serialize = (values: Record<string, unknown>) =>
      db.insert(deliveryResource).values({ id, ...values }).toSPARQL().query;
    const readControl = (
      quads: Quad[],
      readInline: (column: string, key: string) => string | undefined,
      matches: (values: Record<string, unknown>) => boolean,
    ): { raw?: string; journal?: Record<string, unknown> } => {
      const exists = quads.some(quad => quad.subject.termType === 'NamedNode' && quad.subject.value === iri);
      if (!exists) return {};
      const current = readInline('metadata', SUPERAGENT_CONTROL_SLOT);
      if (current === undefined || !matches(relation)) {
        throw new Error('SuperAgent control record does not match its parent Task and Thread');
      }
      const parsed: unknown = JSON.parse(current);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Malformed SuperAgent control record');
      }
      const journal = { ...parsed } as Record<string, unknown>;
      // Delivery's typed predicates are authoritative, including their absence
      // on legacy records. Ignore lease-like values in historical metadata.
      delete journal.leaseExpiresAt;
      delete journal.recoveryPending;
      const literal = (field: 'leaseExpiresAt' | 'recoveryPending', datatype: string): string | undefined => {
        const predicate = deliveryResource.columns[field].options.predicate!;
        const value = resourceLiteral(quads, iri, predicate);
        if (value !== undefined && quads.some(quad => quad.subject.value === iri && quad.predicate.value === predicate &&
            (quad.object.termType !== 'Literal' || quad.object.datatype.value !== datatype))) {
          throw new Error('Invalid SuperAgent lease field datatype');
        }
        return value;
      };
      const leaseExpiresAt = literal('leaseExpiresAt', 'http://www.w3.org/2001/XMLSchema#dateTime');
      const recovery = literal('recoveryPending', 'http://www.w3.org/2001/XMLSchema#boolean');
      if (leaseExpiresAt !== undefined && !Number.isFinite(Date.parse(leaseExpiresAt))) {
        throw new Error('Invalid SuperAgent lease expiry');
      }
      if (recovery !== undefined && !['true', 'false', '1', '0'].includes(recovery)) {
        throw new Error('Invalid SuperAgent recovery flag');
      }
      return { journal, raw: JSON.stringify({
        ...journal,
        ...(leaseExpiresAt === undefined ? {} : { leaseExpiresAt }),
        ...(recovery === undefined ? {} : { recoveryPending: recovery === 'true' || recovery === '1' }),
      }) };
    };
    const writeState: {
      uncertain: boolean;
      intended?: {
        journal: Record<string, unknown>;
        values: Record<string, unknown>;
        result: SupervisorControlResult;
      };
    } = { uncertain: false };
    const conditionalFetch: typeof fetch = async (resource, init) => {
      const writing = init?.method === 'PUT';
      if (writing) writeState.uncertain = true;
      const response = await fetch(resource, init);
      // A known rejection cannot have committed this write. In particular a
      // 412 keeps the existing re-read/recompute loop, without confirmation.
      if (writing && response.status >= 400 && response.status < 500) writeState.uncertain = false;
      return response;
    };
    try {
      return await updateConditionalResource<SupervisorControlResult>({
        iri, resourceName: 'Delivery', allowCreate: true, explicitColumnsOnly: true,
        fetch: conditionalFetch, columns: deliveryResource.columns, serialize,
        update: (quads, readInline, matches) => {
          const current = readControl(quads, readInline, matches);
          const now = new Date();
          const { result, next } = applySupervisorControl(current.raw, input.operation, now);
          if (!next) return { result };
          const { leaseExpiresAt, recoveryPending, ...journal } = next;
          const leaseValues = { leaseExpiresAt: leaseExpiresAt ?? null, recoveryPending: recoveryPending ?? null,
            updatedAt: now };
          const values = current.raw === undefined
            ? { ...relation, ...leaseValues, status: DeliveryStatus.PENDING, createdAt }
            : leaseValues;
          writeState.intended = { journal, values: { ...relation, ...values }, result };
          if (current.raw !== undefined) {
            return { result, values,
              inline: { column: 'metadata', key: SUPERAGENT_CONTROL_SLOT, value: journal } };
          }
          return { result, explicitColumnsOnly: false,
            values: { ...values, metadata: { [SUPERAGENT_CONTROL_SLOT]: journal } } };
        },
      });
    } catch (error) {
      if (!writeState.uncertain || !writeState.intended) throw error;
      const expected = writeState.intended;
      // One strong-ETag read, never another write. An equal owner alone is not
      // proof: renewals must also match the exact new expiry and recovery state.
      try {
        return await updateConditionalResource<SupervisorControlResult>({
          iri, resourceName: 'Delivery', allowCreate: true, columns: deliveryResource.columns,
          fetch, serialize,
          update: (quads, readInline, matches) => {
            const actual = readControl(quads, readInline, matches);
            if (!isDeepStrictEqual(actual.journal, expected.journal) || !matches(expected.values)) {
              throw new Error('SuperAgent control write intent is not present');
            }
            return { result: expected.result };
          },
        });
      } catch (confirmationError) {
        throw new Error('SuperAgent control write could not be confirmed', { cause: confirmationError });
      }
    }
  }

  private taskValues(task: TaskRecordData): Record<string, unknown> {
    const specificationKeys = ['specification', 'specEtag', 'specRevision', 'acknowledgedSpecEtag', 'acknowledgedSpecRevision'];
    for (const metadata of [task.metadata, this.getXpodMetadata(task.metadata)]) {
      if (metadata && specificationKeys.some(key => Object.prototype.hasOwnProperty.call(metadata, key))) {
        throw new Error('Task metadata cannot supply specification authority or acknowledgement');
      }
    }
    // Migration boundary: legacy runtime configuration remains in one Pod metadata adapter.
    const metadata = this.withXpodMetadata(
      this.withTaskAuthBindingMetadata(task.metadata, task.authBinding),
      {
        runner: task.runner,
        triggerKind: task.triggerKind,
        cron: task.cron ?? null,
        intervalSeconds: task.intervalSeconds ?? null,
        eventName: task.eventName ?? null,
        nextRunAt: task.nextRunAt ?? null,
        lastRunAt: task.lastRunAt ?? null,
      },
    );
    return {
      workKey: task.workKey ?? null,
      workDigest: task.workDigest ?? null,
      title: task.title || null,
      assignedTo: task.assignedTo || null,
      source: task.source || null,
      dueAt: this.timestampToIso(task.dueAt) ?? null,
      completedAt: this.timestampToIso(task.completedAt) ?? null,
      notes: task.notes || null,
      priority: task.priority || null,
      instruction: task.prompt,
      specification: task.specification ?? null,
      prompt: task.prompt,
      workspace: task.workspace,
      status: task.status,
      metadata: this.jsonObjectOrNull(metadata),
      createdAt: this.timestampToIso(task.createdAt) ?? new Date().toISOString(),
      updatedAt: this.timestampToIso(task.updatedAt) ?? new Date().toISOString(),
    };
  }

  async admitWorkerTask(task: TaskRecordData, context: StoreContext): Promise<'created' | 'existing'> {
    assertWorkerTaskAdmission(task);
    const db = await this.getDb(context);
    const root = this.ensurePodBaseUrlCache(context, db)?.replace(/\/$/, '');
    if (!root) throw new Error('Authoritative Pod storage binding unavailable');
    const { taskId, iri } = this.resolveOwnedTaskDocument(task.id, root, context);
    const parent = this.resolveOwnedTaskDocument(task.metadata!.parentTaskId as string, root, context);
    if (parent.taskId === taskId) throw new Error('Worker Task cannot be its own parent');
    const result = await updateConditionalResource<'created' | 'existing'>({
      iri, resourceName: 'Task', allowCreate: true,
      fetch: this.runDocumentFetch(context), columns: Task.columns,
      serialize: values => db.insert(Task).values({ id: taskId, ...values }).toSPARQL().query,
      update: quads => {
        if (quads.some(quad => quad.subject.termType === 'NamedNode' && quad.subject.value === iri)) {
          return { result: 'existing' };
        }
        return { result: 'created', values: this.taskValues(task) };
      },
    });
    if (result === 'created') await this.invalidateInlineCache(db);
    return result;
  }

  async saveTask(task: TaskRecordData, context: StoreContext): Promise<void> {
    const db = await this.getDb(context);
    task.id = buildTaskResourceId(task.id);
    await this.invalidateInlineCache(db);
    const existing = await db.findById(Task, task.id) as TaskRecord | null;
    const specification = existing?.specification ?? undefined;
    if (existing && task.specification !== undefined && task.specification !== specification) {
      throw new Error('Task specification may only be selected when creating the Task');
    }
    const binding = preserveTaskWorkBinding(task, existing ? {
      workKey: existing.workKey ?? undefined, workDigest: existing.workDigest ?? undefined,
    } : undefined);
    const values = this.taskValues(task);
    // Never include trusted identity predicates in an ordinary update or insert,
    // including when the initial ORM read raced with a worker admission.
    delete values.workKey;
    delete values.workDigest;

    if (existing) {
      // Ordinary saves never write the binding, including if the initial read
      // raced with a trusted admission. A stale caller cannot clear it.
      delete values.specification;
      await db.updateById(Task, task.id, values);
      task.specification = specification;
    } else {
      await db.insert(Task).values({ id: task.id, ...values });
    }
    await this.invalidateInlineCache(db);
    Object.assign(task, binding);
  }

  async loadTask(taskId: string, context: StoreContext): Promise<TaskRecordData> {
    const db = await this.getDb(context);
    await this.invalidateInlineCache(db);
    return this.loadTaskFromDb(taskId, context, db);
  }

  /** Re-read scheduling authority using the same verified Pod binding and a fresh resource cache. */
  async loadCommittedTask(
    taskId: string, context: StoreContext, signal?: AbortSignal, options?: TaskReadOptions,
  ): Promise<TaskRecordData> {
    signal?.throwIfAborted();
    const task = await this.loadTaskFromDb(taskId, context, await this.openCommittedReadDb(context, signal), options);
    signal?.throwIfAborted();
    return task;
  }

  private async loadTaskFromDb(
    taskId: string, context: StoreContext, db: ReturnType<typeof drizzle>, options?: TaskReadOptions,
  ): Promise<TaskRecordData> {
    const exactId = this.exactTaskId(taskId, context);
    const record = await db.findById(Task, exactId) as TaskRecord | null;
    if (!record) {
      throw new Error(`Task not found: ${taskId}`);
    }
    const task = this.taskRecordToData(record, context);
    return options?.resolveThread === false ? task : this.hydrateTaskThread(task, context, db);
  }

  /**
   * Attach one verified Pi execution binding to an existing unbound recurring
   * Task, in the same Pod document and subject.
   *
   * `saveTask` cannot be used here: it replaces every column from a caller's
   * snapshot, so a concurrent schedule advance or pause would be reverted and a
   * second device could take over a binding it never verified. This reads the
   * exact Task document with its strong ETag, proves the caller's grant against
   * the inline `metadata.authBinding` and `xpodExecutionDevice` the document
   * actually holds, and patches only that one metadata key plus `updatedAt`.
   * Everything else in the document — other subjects, unknown properties and
   * the schedule fields the Task keeps in metadata — is preserved.
   *
   * The readback is a second strong-ETag document read: it proves the committed
   * facts rather than echoing the request, and a document whose metadata became
   * duplicated or unreadable is reported as `uncertain` instead of certified.
   */
  async attachTaskExecutionBinding(
    input: AttachTaskExecutionBindingInput,
    context: StoreContext,
  ): Promise<AttachTaskExecutionBindingResult> {
    const db = await this.getDb(context);
    const podBase = this.ensurePodBaseUrlCache(context)?.replace(/\/$/, '');
    if (!podBase) throw new Error('Authoritative Pod storage binding unavailable');
    const deviceId = assertTaskExecutionDeviceId(input.deviceId);
    const expectedAuthBinding = parseTaskAuthBindingSnapshot(input.expectedAuthBinding);
    if (!expectedAuthBinding || expectedAuthBinding.status !== 'active') {
      throw new Error('Task execution binding requires an active typed credential snapshot');
    }
    const replacement = input.replacementAuthBinding === undefined
      ? expectedAuthBinding : parseTaskAuthBindingSnapshot(input.replacementAuthBinding);
    if (!replacement || replacement.status !== 'active' || replacement.webId !== expectedAuthBinding.webId) {
      throw new Error('Replacement Task grant must be active and belong to the same owner');
    }
    if (input.runner !== DEFAULT_TASK_AGENT.runner) {
      throw new Error('Only the installed Pi runner can be attached to a Task');
    }
    if (typeof input.workspace !== 'string' || !input.workspace) {
      throw new Error('Task execution binding requires a verified workspace');
    }
    if (!Number.isSafeInteger(input.expectedUpdatedAt) || input.expectedUpdatedAt <= 0) {
      throw new Error('Task execution binding requires the exact Task revision');
    }
    const { taskId, iri } = this.resolveOwnedTaskDocument(input.taskId, podBase, context);
    const owner = this.getWebId(context) ?? this.readWebIdFromDatabase(db);
    if (!owner || owner !== expectedAuthBinding.webId) {
      return { outcome: 'refused', reason: 'grant-mismatch', taskId };
    }

    // A missing Task document is a refusal the caller can act on, not an
    // adapter read error. The conditional write re-reads the same URL with its
    // ETag, so this probe only distinguishes "absent" from "unreadable".
    const documentUrl = new URL(iri);
    documentUrl.hash = '';
    const probe = await this.runDocumentFetch(context)(documentUrl.href, {
      headers: { accept: 'text/turtle' }, cache: 'no-store', redirect: 'error',
    });
    await probe.arrayBuffer();
    if (probe.status === 404) {
      return { outcome: 'refused', reason: 'not-found', taskId };
    }
    const serialize = (values: Record<string, unknown>): string =>
      db.insert(Task).values({ id: taskId, ...values }).toSPARQL().query;

    let writeUpdatedAt: number | undefined;
    const step = await updateConditionalResource<
      | { step: 'refused'; reason: TaskExecutionBindingRefusal }
      | { step: 'duplicate' }
      | { step: 'written' }
    >({
      iri, fetch: this.runDocumentFetch(context), columns: Task.columns,
      // Only the inline metadata key and `updatedAt` are replaced; the whole
      // column set is never re-serialized over the document.
      explicitColumnsOnly: true,
      serialize,
      update: (quads, readInline) => {
        const state = this.readTaskExecutionBindingState(quads, iri);
        const decision = decideTaskExecutionBindingAttach({
          deviceId, runner: input.runner, workspace: input.workspace,
          expectedAuthBinding: state.deviceId === deviceId ? replacement : expectedAuthBinding,
          expectedUpdatedAt: input.expectedUpdatedAt,
        }, state, nowTimestamp());
        if (decision.decision === 'duplicate') {
          // This device already holds the binding. Keep it instead of patching
          // the same value again; the readback still proves the committed facts.
          return { result: { step: 'duplicate' } };
        }
        if (decision.decision === 'refused') {
          return { result: { step: 'refused', reason: decision.reason } };
        }
        // A pre-existing owner can still need to recover its current due Run.
        // Check the occurrence under the same ETag as the binding, so a claim
        // committed between a read and this PUT also prevents adoption.
        if (input.replacementAuthBinding !== undefined && state.nextRunAt !== undefined &&
            (state.triggerKind === 'interval' || state.triggerKind === 'cron')) {
          const { requestId } = scheduledTaskOccurrenceIdentity({
            taskId, schedule: state.triggerKind, scheduledFor: state.nextRunAt,
          });
          if (readInline('metadata', scheduledTaskOccurrenceMetadataKey(requestId)) !== undefined) {
            return { result: { step: 'refused', reason: 'occurrence-in-progress' } };
          }
        }
        writeUpdatedAt = decision.updatedAt;
        return {
          result: { step: 'written' },
          // A Date serializes as xsd:dateTime, matching the stored relation.
          values: { updatedAt: new Date(decision.updatedAt * 1000) },
          inline: [
            { column: 'metadata', key: TASK_EXECUTION_DEVICE_METADATA, value: deviceId },
            ...(sameTaskAuthBinding(expectedAuthBinding, replacement) ? [] :
              [{ column: 'metadata', key: 'authBinding', value: replacement }]),
          ],
        };
      },
    });
    if (step.step === 'refused') {
      return { outcome: 'refused', reason: step.reason, taskId };
    }
    // A duplicate attaches nothing, so the revision the caller read is the
    // baseline it must still be compared against.
    const baselineUpdatedAt = step.step === 'written' ? writeUpdatedAt : input.expectedUpdatedAt;
    if (baselineUpdatedAt === undefined) {
      throw new Error('Task execution binding wrote without a revision');
    }
    return this.certifyTaskExecutionBinding({
      taskId, iri, deviceId, expectedAuthBinding: replacement, serialize,
      workspace: input.workspace, runner: input.runner,
      changed: step.step === 'written',
      baselineUpdatedAt,
    }, context);
  }

  /**
   * Prove the committed binding from a fresh strong-ETag read of the document.
   *
   * This reuses the same conditional-document boundary in read-only form (an
   * update that returns no values never PUTs), so duplicates are surfaced by the
   * same rules that guard the write instead of being lost by a lenient read.
   */
  private async certifyTaskExecutionBinding(
    input: {
      taskId: string;
      iri: string;
      deviceId: string;
      expectedAuthBinding: TaskAuthBindingSnapshot;
      workspace: string;
      runner: string;
      /** Revision this call wrote, or the caller's revision when it only proved a duplicate. */
      baselineUpdatedAt: number;
      changed: boolean;
      serialize(values: Record<string, unknown>): string;
    },
    context: StoreContext,
  ): Promise<AttachTaskExecutionBindingResult> {
    let state: TaskExecutionBindingState;
    try {
      state = await updateConditionalResource<TaskExecutionBindingState>({
        iri: input.iri, fetch: this.runDocumentFetch(context), columns: Task.columns,
        serialize: input.serialize,
        update: quads => ({ result: this.readTaskExecutionBindingState(quads, input.iri) }),
      });
    } catch {
      // The write is already committed; a read that cannot happen under the
      // same strong-ETag boundary proves nothing, so never claim certification.
      return { outcome: 'uncertain', reason: 'readback-unavailable', taskId: input.taskId, iri: input.iri };
    }
    if (!state.exists) {
      return { outcome: 'uncertain', reason: 'readback-mismatch', taskId: input.taskId, iri: input.iri };
    }
    if (state.metadataObjects !== 1 || !state.metadataOwned || state.ambiguous || state.ambiguousDocument) {
      return { outcome: 'uncertain', reason: 'readback-ambiguous', taskId: input.taskId, iri: input.iri };
    }
    const { createdAt, updatedAt, workspace, runner, status, triggerKind } = state;
    if (state.deviceId !== input.deviceId
      || !state.authBinding || !sameTaskAuthBinding(state.authBinding, input.expectedAuthBinding)
      || !workspace || workspace !== input.workspace
      || !runner || runner !== input.runner
      || !isRecurringTaskTrigger(triggerKind)
      || !status || hasEndedTaskStatus(status)
      || createdAt === undefined || updatedAt === undefined) {
      return { outcome: 'uncertain', reason: 'readback-mismatch', taskId: input.taskId, iri: input.iri };
    }
    return {
      outcome: 'certified',
      certificate: {
        taskId: input.taskId,
        iri: input.iri,
        deviceId: state.deviceId,
        authBinding: state.authBinding,
        workspace,
        runner,
        triggerKind: triggerKind as TaskExecutionBindingCertificate['triggerKind'],
        status: status as TaskExecutionBindingCertificate['status'],
        createdAt,
        updatedAt,
        changed: input.changed,
        // A stale legacy `saveTask` may still land after this write; this read
        // proves the binding existed at certification time. A later revision is
        // reported by the next exact read, and the service/scheduler must check
        // the device marker again after it advances the schedule.
        superseded: updatedAt !== input.baselineUpdatedAt,
      },
    };
  }

  async claimScheduledTaskOccurrence(
    input: ScheduledTaskClaimInput,
    context: StoreContext,
  ): Promise<ScheduledTaskClaimResult> {
    const db = await this.getDb(context);
    const podBase = this.ensurePodBaseUrlCache(context)?.replace(/\/$/, '');
    if (!podBase) throw new Error('Authoritative Pod storage binding unavailable');
    const { taskId, iri } = this.resolveOwnedTaskDocument(input.taskId, podBase, context);
    if (input.schedule !== 'cron' && input.schedule !== 'interval') throw new Error('Invalid recurring Task schedule');
    const { requestId, runId } = scheduledTaskOccurrenceIdentity({ ...input, taskId });
    const key = scheduledTaskOccurrenceMetadataKey(requestId);
    if (input.owner.kind !== 'legacy' && input.owner.kind !== 'device') throw new Error('Invalid Task occurrence owner');
    const owner: ScheduledTaskClaimOwner = input.owner.kind === 'device'
      ? { kind: 'device', deviceId: assertTaskExecutionDeviceId(input.owner.deviceId) }
      : { kind: 'legacy' };
    return updateConditionalResource<ScheduledTaskClaimResult>({
      iri,
      resourceName: 'Task',
      fetch: this.runDocumentFetch(context),
      columns: Task.columns,
      serialize: values => db.insert(Task).values({ id: taskId, ...values }).toSPARQL().query,
      update: (quads, readInline) => {
        const state = this.readTaskExecutionBindingState(quads, iri);
        if (!state.exists || state.ambiguous || state.ambiguousDocument ||
            state.metadataObjects > 1 || (state.metadataObjects === 1 && !state.metadataOwned)) {
          return { result: { status: 'refused' } };
        }
        const raw = readInline('metadata', key);
        const stored = raw === undefined ? null : JSON.parse(raw) as TaskOccurrenceClaim;
        if (raw !== undefined && stored === null) return { result: { status: 'refused' } };
        const isAcp = parseRunnerReference(state.runner)?.protocol === 'acp';
        // An older native ACP task may still have an independently verified local enrollment.
        // The committed Task must remain unbound and use the runner that the resolver verified.
        const admittedDevice = state.deviceId ?? (
          owner.kind === 'device' && isAcp && input.legacyAcpRunner === state.runner ? owner.deviceId : undefined
        );
        const activeSchedule: TaskOccurrenceClaimTaskState['activeSchedule'] = state.status === 'active' &&
          (state.triggerKind === 'cron' || state.triggerKind === 'interval') &&
          state.nextRunAt !== undefined && state.nextRunAt <= nowTimestamp() && (owner.kind !== 'legacy' || !isAcp) &&
          (!state.authBinding || state.authBinding.status === 'active')
          ? { kind: state.triggerKind, dueAt: state.nextRunAt }
          : null;
        const decision = decideTaskOccurrenceClaim({
          occurrence: { taskId, scheduleKind: input.schedule, dueAt: input.scheduledFor },
          task: { id: taskId, assignedDeviceId: admittedDevice, activeSchedule },
          claimant: owner,
          persistedClaim: stored,
          expectedRunId: runId,
        });
        if (decision.decision === 'refused') return { result: { status: 'refused' } };
        const result = { runId: decision.claim.runId, owner: decision.claim.owner };
        if (decision.decision === 'existing-claim') return { result: { ...result, status: 'existing' } };
        return {
          result: { ...result, status: 'claimed' },
          inline: { column: 'metadata', key, value: decision.claim },
        };
      },
    });
  }

  async recordRecurringTaskRunTime(
    taskRef: string, kind: 'manual' | 'event', at: number, context: StoreContext,
  ): Promise<void> {
    if (!Number.isSafeInteger(at) || at < 0) throw new Error('Invalid recurring Task Run timestamp');
    const db = await this.getDb(context);
    const podBase = this.ensurePodBaseUrlCache(context)?.replace(/\/$/, '');
    if (!podBase) throw new Error('Authoritative Pod storage binding unavailable');
    const { taskId, iri } = this.resolveOwnedTaskDocument(taskRef, podBase, context);
    await updateConditionalResource<void>({
      iri,
      resourceName: 'Task',
      fetch: this.runDocumentFetch(context),
      columns: Task.columns,
      explicitColumnsOnly: true,
      serialize: values => db.insert(Task).values({ id: taskId, ...values }).toSPARQL().query,
      update: (quads, readInline) => {
        const state = this.readTaskExecutionBindingState(quads, iri);
        if (!state.exists || state.ambiguous || state.ambiguousDocument ||
            state.metadataObjects !== 1 || !state.metadataOwned || state.updatedAt === undefined) {
          throw new Error('Cannot determine the current Task schedule');
        }
        if (!isRecurringTaskTrigger(state.triggerKind) || (kind === 'event' && state.triggerKind !== 'event') ||
            (state.status !== 'active' && !(kind === 'manual' && state.status === 'blocked'))) return { result: undefined };
        const raw = readInline('metadata', 'xpod');
        const current = raw ? this.getXpodMetadata({ xpod: JSON.parse(raw) as unknown }) : undefined;
        if (!current) throw new Error('Cannot determine the current Task schedule');
        if (typeof current.lastRunAt === 'number' && current.lastRunAt >= at) return { result: undefined };
        return {
          result: undefined,
          values: { updatedAt: new Date(Math.max(nowTimestamp(), state.updatedAt + 1) * 1000) },
          inline: { column: 'metadata', key: 'xpod', value: { ...current, lastRunAt: at } },
        };
      },
    });
  }

  async setRecurringTaskPaused(taskRef: string, paused: boolean, context: StoreContext): Promise<TaskRecordData> {
    const db = await this.getDb(context);
    const podBase = this.ensurePodBaseUrlCache(context)?.replace(/\/$/, '');
    if (!podBase) throw new Error('Authoritative Pod storage binding unavailable');
    const { taskId, iri } = this.resolveOwnedTaskDocument(taskRef, podBase, context);
    await updateConditionalResource<void>({
      iri,
      resourceName: 'Task',
      fetch: this.runDocumentFetch(context),
      columns: Task.columns,
      explicitColumnsOnly: true,
      serialize: values => db.insert(Task).values({ id: taskId, ...values }).toSPARQL().query,
      update: (quads, readInline) => {
        const state = this.readTaskExecutionBindingState(quads, iri);
        if (!state.exists || state.ambiguous || state.ambiguousDocument ||
            state.metadataObjects !== 1 || !state.metadataOwned || state.updatedAt === undefined) {
          throw new Error('Cannot determine the current Task schedule');
        }
        if (!state.authBinding || !isRecurringTaskTrigger(state.triggerKind)) throw new Error('Task has no recurring schedule');
        if (state.status !== 'active' && state.status !== 'blocked') throw new Error('Task has ended');

        const now = nowTimestamp();
        const values = {
          status: paused ? 'blocked' : 'active',
          updatedAt: new Date(Math.max(now, state.updatedAt + 1) * 1000),
        };
        if (paused || state.triggerKind === 'event') return { result: undefined, values };

        const raw = readInline('metadata', 'xpod');
        const current = raw ? this.getXpodMetadata({ xpod: JSON.parse(raw) as unknown }) : undefined;
        if (!current) throw new Error('Cannot determine the current Task schedule');
        const { cron, intervalSeconds } = current;
        let nextRunAt: number;
        if (state.triggerKind === 'cron' && typeof cron === 'string') {
          nextRunAt = nextCronOccurrence(cron, now);
        } else if (state.triggerKind === 'interval' && typeof intervalSeconds === 'number' &&
            Number.isSafeInteger(intervalSeconds) && intervalSeconds > 0) {
          nextRunAt = now + intervalSeconds;
        } else {
          throw new Error('Cannot resume an invalid Task schedule');
        }
        return {
          result: undefined, values,
          inline: { column: 'metadata', key: 'xpod', value: { ...current, nextRunAt } },
        };
      },
    });
    return this.loadCommittedTask(taskId, context);
  }

  async advanceScheduledTaskOccurrence(
    input: ScheduledTaskAdvanceInput,
    context: StoreContext,
  ): Promise<boolean> {
    if (!Number.isSafeInteger(input.scheduledFor) || !Number.isSafeInteger(input.nextRunAt) ||
        input.scheduledFor < 0 || input.nextRunAt <= input.scheduledFor) {
      throw new Error('Invalid recurring Task schedule advance');
    }
    const db = await this.getDb(context);
    const podBase = this.ensurePodBaseUrlCache(context)?.replace(/\/$/, '');
    if (!podBase) throw new Error('Authoritative Pod storage binding unavailable');
    const { taskId, iri } = this.resolveOwnedTaskDocument(input.taskId, podBase, context);
    return updateConditionalResource<boolean>({
      iri,
      resourceName: 'Task',
      fetch: this.runDocumentFetch(context),
      columns: Task.columns,
      explicitColumnsOnly: true,
      serialize: values => db.insert(Task).values({ id: taskId, ...values }).toSPARQL().query,
      update: (quads, readInline) => {
        const state = this.readTaskExecutionBindingState(quads, iri);
        if (!state.exists || state.ambiguous || state.ambiguousDocument ||
            state.metadataObjects !== 1 || !state.metadataOwned || state.updatedAt === undefined ||
            state.status !== 'active' || state.triggerKind !== input.schedule ||
            state.nextRunAt !== input.scheduledFor) return { result: false };
        const raw = readInline('metadata', 'xpod');
        if (!raw) return { result: false };
        const current: unknown = JSON.parse(raw);
        if (!current || typeof current !== 'object' || Array.isArray(current)) return { result: false };
        const schedule = current as Record<string, unknown>;
        if (input.schedule === 'interval' ? schedule.intervalSeconds !== input.intervalSeconds : schedule.cron !== input.cron) {
          return { result: false };
        }
        return {
          result: true,
          values: { updatedAt: new Date(Math.max(nowTimestamp(), state.updatedAt + 1) * 1000) },
          inline: {
            column: 'metadata', key: 'xpod',
            value: { ...schedule, lastRunAt: input.scheduledFor, nextRunAt: input.nextRunAt },
          },
        };
      },
    });
  }

  /** Use the same Task subject for binding, claiming and schedule updates. */
  private resolveOwnedTaskDocument(taskRef: string, podBase: string, context: StoreContext): {
    taskId: string;
    iri: string;
  } {
    const relation = this.toResourceRelation(Task, taskRef, context) ?? taskRef;
    const taskBase = `${podBase}/.data/task/`;
    if (/^https?:\/\//.test(relation) && !relation.startsWith(taskBase)) {
      throw new Error('Target Task must live under this Pod Task document base');
    }
    const taskId = buildTaskResourceId(/^https?:\/\//.test(relation) ? relation.slice(taskBase.length) : relation);
    const iri = expandTaskResource(podBase, taskId);
    if (!iri.startsWith(taskBase) || !iri.includes('#')) {
      throw new Error('Task execution binding must target this Pod Task document');
    }
    return { taskId, iri };
  }

  /** Extract the committed facts from the exact document being mutated or proved. */
  private readTaskExecutionBindingState(quads: Quad[], iri: string): TaskExecutionBindingState & { parentTaskId?: string } {
    const columns = Task.columns as unknown as Record<string, { options: { predicate?: string } }>;
    const predicate = (field: string): string => {
      const value = columns[field]?.options.predicate;
      if (!value) throw new Error(`Task column has no predicate: ${field}`);
      return value;
    };
    let ambiguousDocument = false;
    const single = (field: string, termType: 'Literal' | 'NamedNode'): string | undefined => {
      const values = quads.filter(quad => quad.subject.termType === 'NamedNode'
        && quad.subject.value === iri && quad.predicate.value === predicate(field));
      if (values.length > 1 || values.some(quad => quad.object.termType !== termType)) {
        // A repeated or mistyped row property is a document the decision cannot
        // prove. Report it as a refusal instead of throwing out of the write.
        ambiguousDocument = true;
        return undefined;
      }
      return values[0]?.object.value;
    };
    const literal = (field: string) => single(field, 'Literal');
    // `workspace` is an IRI reference in the shared Task model, never a literal.
    const iriValue = (field: string) => single(field, 'NamedNode');
    const exists = quads.some(quad => quad.subject.termType === 'NamedNode' && quad.subject.value === iri);
    if (!exists) {
      return {
        exists: false, metadataObjects: 0, metadataOwned: false, ambiguous: false, ambiguousDocument: false,
      };
    }
    const metadataLinks = quads.filter(quad => quad.subject.termType === 'NamedNode'
      && quad.subject.value === iri && quad.predicate.value === predicate('metadata'));
    const metadataChild = metadataLinks.length === 1 ? metadataLinks[0].object : undefined;
    // drizzle-solid before 0.3.25 derived the child from the document only, so
    // every Task in one file linked the same `#metadata-1` node. A node this
    // Task does not own cannot be patched: it is shared state, not this row's.
    const metadataOwned = metadataChild !== undefined && (metadataChild.termType === 'BlankNode'
      || (metadataChild.termType === 'NamedNode' && metadataChild.value.startsWith(`${iri}/`)));
    const decoded = metadataChild === undefined
      ? { metadata: undefined, ambiguous: false }
      : this.readInlineMetadataChild(quads, metadataChild);
    const metadata = decoded.metadata;
    const xpod = this.getXpodMetadata(metadata);
    const authBinding = metadata?.authBinding === undefined
      ? undefined
      : parseTaskAuthBindingSnapshot(metadata.authBinding);
    const device = metadata?.[TASK_EXECUTION_DEVICE_METADATA];
    const timestamp = (value: string | undefined): number | undefined => {
      if (value === undefined) return undefined;
      const parsed = Date.parse(value) / 1000;
      return Number.isFinite(parsed) ? Math.floor(parsed) : undefined;
    };
    const workspace = iriValue('workspace');
    const status = literal('status');
    const createdAt = timestamp(literal('createdAt'));
    const updatedAt = timestamp(literal('updatedAt'));
    return {
      exists,
      metadataObjects: metadataLinks.length,
      metadataOwned,
      ambiguousDocument,
      ambiguous: decoded.ambiguous
        || (metadataLinks.length === 1 && metadata === undefined)
        || (metadata?.xpod !== undefined && xpod === undefined)
        || (metadata?.authBinding !== undefined && authBinding === undefined)
        || (device !== undefined && (typeof device !== 'string' || device.length === 0 || device !== device.trim()))
        || (metadata?.parentTaskId !== undefined && typeof metadata.parentTaskId !== 'string')
        || Array.isArray(xpod?.runner) || Array.isArray(xpod?.triggerKind),
      deviceId: typeof device === 'string' && device ? device : undefined,
      parentTaskId: typeof metadata?.parentTaskId === 'string' ? metadata.parentTaskId : undefined,
      authBinding,
      workspace,
      status,
      runner: typeof xpod?.runner === 'string' ? xpod.runner : undefined,
      triggerKind: typeof xpod?.triggerKind === 'string' ? xpod.triggerKind : undefined,
      nextRunAt: typeof xpod?.nextRunAt === 'number' ? xpod.nextRunAt : undefined,
      createdAt,
      updatedAt,
    };
  }

  /**
   * Read the inline metadata child named by the Task's `metadata` relation.
   *
   * Only child properties are decoded; a child shared with another subject or a
   * repeated property is refused by the caller because the decision would be
   * ambiguous. Unknown properties are kept in the returned object but this path
   * never writes them back.
   */
  private readInlineMetadataChild(
    quads: Quad[],
    child: Quad['object'],
  ): { metadata: Record<string, unknown> | undefined; ambiguous: boolean } {
    if (child.termType !== 'NamedNode' && child.termType !== 'BlankNode') {
      return { metadata: undefined, ambiguous: true };
    }
    const entry = (quad: Quad): string => {
      const value = quad.predicate.value;
      const hash = value.lastIndexOf('#');
      const slash = value.lastIndexOf('/');
      return value.slice(Math.max(hash, slash) + 1);
    };
    const metadata: Record<string, unknown> = {};
    let ambiguous = false;
    for (const quad of quads) {
      if (!quad.subject.equals(child)) continue;
      const key = entry(quad);
      let value: unknown;
      if (quad.object.termType === 'Literal') {
        value = quad.object.value;
      } else if (quad.object.termType === 'NamedNode' && REFERENCE_METADATA_KEYS.has(key)) {
        value = quad.object.value;
      } else {
        // A non-literal child property cannot be one of the JSON metadata
        // values the Task schema writes; do not attribute it to this Task.
        ambiguous = true;
        continue;
      }
      if (quad.object.termType === 'Literal' && quad.object.datatype?.value.includes('#json')) {
        try {
          value = JSON.parse(quad.object.value) as unknown;
        } catch {
          ambiguous = true;
          continue;
        }
      }
      const existing = metadata[key];
      if (existing === undefined) {
        metadata[key] = value;
      } else if (Array.isArray(existing)) {
        existing.push(value);
      } else {
        metadata[key] = [existing, value];
      }
    }
    return { metadata, ambiguous };
  }

  async listTasks(options: TaskListOptions, context: StoreContext, assignedIds?: readonly string[]): Promise<TaskRecordData[]> {
    const db = await this.getDb(context);
    await this.invalidateInlineCache(db);
    const records: TaskRecord[] = assignedIds ? [] : await db.select().from(Task) as TaskRecord[];
    if (assignedIds) {
      // Collection reads can omit inline metadata. The local assignment index
      // gives the managed scheduler exact subjects with complete trigger state.
      for (const id of assignedIds) {
        const record = await db.findById(Task, this.exactTaskId(id, context)) as TaskRecord | null;
        if (record) records.push(record);
      }
    }
    const dueAt = options.dueAt ?? nowTimestamp();
    let tasks = records.map((record) => this.taskRecordToData(record, context));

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
    return Promise.all(tasks.slice(0, options.limit ?? tasks.length).map(task => this.hydrateTaskThread(task, context)));
  }

  private exactTaskId(taskId: string, context: StoreContext): string {
    return buildTaskResourceId(this.toResourceRelation(Task, taskId, context) ?? taskId);
  }

  /** Thread owns its Task parent relation; do not put the shared link in adapter metadata. */
  private async hydrateTaskThread(task: TaskRecordData, context: StoreContext, exactDb?: ReturnType<typeof drizzle>): Promise<TaskRecordData> {
    if (task.thread || !task.authBinding) return task;
    const db = exactDb ?? await this.getDb(context);
    const parent = this.resolveTaskParentResource(task.id, context);
    const threads = await db.select().from(Thread).where(eq(Thread.parent, parent)) as ThreadRecord[];
    const latest = threads.sort((left, right) =>
      (this.isoToTimestamp(right.updatedAt) ?? 0) - (this.isoToTimestamp(left.updatedAt) ?? 0))[0];
    return { ...task, thread: latest?.id ?? '' };
  }

  async saveTaskAuthCredential(input: {
    id: string;
    apiKey: string;
    displayName?: string;
    expiresAt?: number;
  }, context: StoreContext): Promise<{
    id: string;
    service: string;
    status: string;
    apiKey?: string | null;
    label?: string | null;
    oauthExpiresAt?: string | Date | null;
    createdAt?: string | Date | null;
  }> {
    const db = await this.getDb(context);
    const values = {
      service: TASK_AUTH_CREDENTIAL_SERVICE,
      status: CredentialStatus.ACTIVE,
      apiKey: input.apiKey,
      label: input.displayName ?? null,
      oauthExpiresAt: this.timestampToIso(input.expiresAt),
    };
    const existing = await db.findById(Credential, input.id);
    if (existing) {
      await db.updateById(Credential, input.id, values);
      return {
        ...existing,
        ...values,
        id: input.id,
      };
    }

    await db.insert(Credential).values({
      id: input.id,
      ...values,
    });
    return {
      id: input.id,
      ...values,
      createdAt: new Date().toISOString(),
    };
  }

  async loadTaskAuthCredential(id: string, context: StoreContext): Promise<{
    id: string;
    service: string;
    status: string;
    apiKey?: string | null;
    label?: string | null;
    oauthExpiresAt?: string | Date | null;
    createdAt?: string | Date | null;
  } | undefined> {
    const db = await this.getDb(context);
    const credential = await db.findById(Credential, id);
    if (!credential || credential.service !== TASK_AUTH_CREDENTIAL_SERVICE) {
      return undefined;
    }
    return credential;
  }

  // =========================================================================
  // Evidence & Report Operations (@undefineds.co/models)
  // =========================================================================

  /**
   * Invalidate Comunica's in-process HTTP cache before reading resources with
   * inline `object()` columns (`metadata`, `metricFacts`) to work around F-13
   * (docs/issues/2026-12-02-drizzle-solid-findbyid-array-and-idp-sp.md).
   */
  private async invalidateInlineCache(db: any, url?: string): Promise<void> {
    try {
      const executor = db?.getDialect?.()?.getSPARQLExecutor?.();
      if (typeof executor?.invalidateHttpCache === 'function') {
        await executor.invalidateHttpCache(url);
      }
    } catch (error) {
      this.logger.debug(`Failed to invalidate drizzle HTTP cache: ${error}`);
    }
  }

  private toDateValue(value: Date | string | null | undefined): Date | undefined {
    if (!value) {
      return undefined;
    }
    const parsed = value instanceof Date ? value : new Date(value);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
  }

  private normalizeTaskRelationInput(value: string | null | undefined): string | undefined {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (!trimmed) {
      return undefined;
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
      return trimmed;
    }
    const stripped = trimmed.replace(/^\/+/, '').replace(/^\.data\//, '');
    return stripped.startsWith('task/') ? stripped.slice('task/'.length) : stripped;
  }

  private normalizeDataRelationInput(value: string | null | undefined): string | undefined {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (!trimmed) {
      return undefined;
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
      return trimmed;
    }
    return trimmed.replace(/^\/+/, '').replace(/^\.data\//, '');
  }

  private resolveAboutUriInput(value: string, context: StoreContext): string {
    const trimmed = value.trim();
    if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
      return trimmed;
    }
    if (trimmed.startsWith('index.ttl#')) {
      return this.resolveTaskParentResource(trimmed, context);
    }
    return this.resolveDataResource(trimmed, context);
  }

  private resolveLinkedResourceIri(
    db: any,
    resource: { buildIriForDatabase(database: any, idOrRow: any): string },
    value: string | undefined,
    context: StoreContext,
    isTask = false,
  ): string | undefined {
    if (!value) {
      return undefined;
    }
    const normalized = isTask
      ? this.normalizeTaskRelationInput(value)
      : this.normalizeDataRelationInput(value);
    if (!normalized) {
      return undefined;
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(normalized)) {
      return normalized;
    }
    if (typeof resource.buildIriForDatabase === 'function' && this.readPodUrlFromDatabase(db)) {
      try {
        return resource.buildIriForDatabase(db, normalized);
      } catch {
        // Fall through to context-derived Pod base URL.
      }
    }
    return isTask
      ? this.resolveTaskParentResource(normalized, context)
      : this.resolveDataResource(normalized, context);
  }

  private sameLinkedResourceRef(
    db: any,
    resource: { buildIriForDatabase(database: any, idOrRow: any): string },
    left: string | null | undefined,
    right: string | null | undefined,
    context: StoreContext,
    isTask = false,
  ): boolean {
    if (!left || !right) {
      return false;
    }
    const leftNorm = isTask ? this.normalizeTaskRelationInput(left) : this.normalizeDataRelationInput(left);
    const rightNorm = isTask ? this.normalizeTaskRelationInput(right) : this.normalizeDataRelationInput(right);
    if (!leftNorm || !rightNorm) {
      return false;
    }
    if (leftNorm === rightNorm) {
      return true;
    }
    const leftIri = this.resolveLinkedResourceIri(db, resource, leftNorm, context, isTask);
    const rightIri = this.resolveLinkedResourceIri(db, resource, rightNorm, context, isTask);
    return Boolean(leftIri && rightIri && leftIri === rightIri);
  }

  private resolveInsertResourceId(
    resource: typeof evidenceResource | typeof reportResource,
    inputId: string | undefined,
    templateRow: Record<string, unknown>,
    fallbackPrefix: string,
  ): string {
    const trimmed = inputId?.trim();
    if (trimmed) {
      if (/^https?:\/\//i.test(trimmed)) {
        const parsed = parsePodResourceRef(resource as never, trimmed)?.resourceId;
        if (parsed) {
          return parsed;
        }
      }
      if (isBaseRelativeResourceId(trimmed)) {
        return trimmed;
      }
    }

    const localKey = trimmed || generateId(fallbackPrefix);
    const defaultValue = (resource.columns?.id?.options as { defaultValue?: unknown } | undefined)?.defaultValue;
    if (typeof defaultValue === 'function') {
      return String(defaultValue(localKey, templateRow));
    }
    if (typeof defaultValue === 'string') {
      return renderDefaultIdTemplate(defaultValue, {
        key: localKey,
        row: templateRow,
        resource: resource as never,
      });
    }
    return localKey;
  }

  private async selectAllResourceRows<T>(db: any, resource: any): Promise<T[]> {
    const query = db.select().from(resource);
    const rows = typeof query?.execute === 'function' ? await query.execute() : await query;
    return Array.isArray(rows) ? rows as T[] : [];
  }

  private formatSparqlIri(value: string): string {
    if (!/^[a-z][a-z0-9+.-]*:/iu.test(value) || /[\u0000-\u0020\u007f<>"{}|^`\\]/u.test(value)) {
      throw new Error(`Invalid IRI for report evidence link: ${value}`);
    }
    return `<${value}>`;
  }

  /**
   * Resolve and validate `reportResource.evidence[]` IRIs before any Pod write
   * so invalid IRIs fail fast without leaving partial records behind.
   */
  private resolveAndValidateEvidenceIris(
    db: any,
    context: StoreContext,
    evidenceRefs: string[],
  ): string[] {
    const unique = new Set<string>();
    for (const ref of evidenceRefs) {
      if (typeof ref !== 'string' || ref.length === 0 || /[\u0000-\u0020\u007f<>"{}|^`\\]/u.test(ref)) {
        throw new Error(`Invalid IRI for report evidence link: ${String(ref)}`);
      }
      const iri = this.resolveLinkedResourceIri(db, evidenceResource, ref, context) ?? ref;
      this.formatSparqlIri(iri);
      unique.add(iri);
    }
    return [...unique];
  }

  private parseInlineObject(value: JsonObjectSource): Record<string, unknown> | undefined {
    const parsed = this.parseJsonObject(value);
    if (!parsed) {
      return undefined;
    }
    const stripSyntheticNodeKeys = (input: Record<string, unknown>): Record<string, unknown> => {
      const nodeIri = typeof input['@id'] === 'string' ? input['@id'] : undefined;
      const result: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(input)) {
        if (key === '@id') {
          continue;
        }
        if (key === 'id' && nodeIri && typeof entry === 'string' && nodeIri.endsWith(entry)) {
          continue;
        }
        if (entry && typeof entry === 'object' && !Array.isArray(entry) && !(entry instanceof Date)) {
          result[key] = stripSyntheticNodeKeys(entry as Record<string, unknown>);
        } else {
          result[key] = entry;
        }
      }
      return result;
    };
    const cleaned = stripSyntheticNodeKeys(parsed);
    return Object.keys(cleaned).length > 0 ? cleaned : undefined;
  }

  private evidenceRecordToData(record: Record<string, any>, context: StoreContext): EvidenceRecordData {
    const rawId = typeof record.id === 'string' && record.id
      ? record.id
      : (typeof record['@id'] === 'string' ? record['@id'] : '');
    const id = this.toResourceRelation(evidenceResource, rawId, context) ?? rawId;
    return {
      id,
      evidenceKind: String(record.evidenceKind ?? ''),
      about: String(record.about ?? ''),
      issue: this.toResourceRelation(issueResource, record.issue, context),
      task: this.toResourceRelation(Task, record.task, context),
      delivery: this.toResourceRelation(deliveryResource, record.delivery, context),
      run: this.toResourceRelation(Run, record.run, context),
      thread: this.toResourceRelation(Thread, record.thread, context),
      summary: typeof record.summary === 'string' ? record.summary : undefined,
      specification: typeof record.specification === 'string' ? record.specification : undefined,
      specEtag: typeof record.specEtag === 'string' ? record.specEtag : undefined,
      specRevision: record.specRevision === undefined || record.specRevision === null ? undefined : Number(record.specRevision),
      source: typeof record.source === 'string' ? record.source : undefined,
      actor: typeof record.actor === 'string' ? record.actor : undefined,
      outcome: typeof record.outcome === 'string' ? record.outcome : undefined,
      metadata: this.parseInlineObject(record.metadata),
      createdAt: this.toDateValue(record.createdAt) ?? new Date(),
    };
  }

  private reportRecordToData(record: Record<string, any>, context: StoreContext): ReportRecordData {
    const rawId = typeof record.id === 'string' && record.id
      ? record.id
      : (typeof record['@id'] === 'string' ? record['@id'] : '');
    const id = this.toResourceRelation(reportResource, rawId, context) ?? rawId;
    const rawEvidence = Array.isArray(record.evidence)
      ? record.evidence
      : (typeof record.evidence === 'string' && record.evidence.trim() ? [record.evidence] : []);
    const evidence = [...new Set(
      rawEvidence
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => this.toResourceRelation(evidenceResource, item, context) ?? item),
    )];

    return {
      id,
      reportKind: String(record.reportKind ?? ''),
      status: String(record.status ?? ReportStatus.DRAFT),
      outcome: typeof record.outcome === 'string' ? record.outcome : undefined,
      about: String(record.about ?? ''),
      issue: this.toResourceRelation(issueResource, record.issue, context),
      task: this.toResourceRelation(Task, record.task, context),
      delivery: this.toResourceRelation(deliveryResource, record.delivery, context),
      run: this.toResourceRelation(Run, record.run, context),
      thread: this.toResourceRelation(Thread, record.thread, context),
      evidence,
      summary: String(record.summary ?? ''),
      reviewerRun: this.toResourceRelation(Run, record.reviewerRun, context),
      evidenceDigest: typeof record.evidenceDigest === 'string' ? record.evidenceDigest : undefined,
      reviewer: typeof record.reviewer === 'string' ? record.reviewer : undefined,
      actor: typeof record.actor === 'string' ? record.actor : undefined,
      specification: typeof record.specification === 'string' ? record.specification : undefined,
      specEtag: typeof record.specEtag === 'string' ? record.specEtag : undefined,
      specRevision: record.specRevision === undefined || record.specRevision === null ? undefined : Number(record.specRevision),
      source: typeof record.source === 'string' ? record.source : undefined,
      metricFacts: this.parseInlineObject(record.metricFacts),
      metadata: this.parseInlineObject(record.metadata),
      createdAt: this.toDateValue(record.createdAt) ?? new Date(),
      publishedAt: this.toDateValue(record.publishedAt),
      updatedAt: this.toDateValue(record.updatedAt) ?? this.toDateValue(record.createdAt) ?? new Date(),
    };
  }

  /** Read an Evidence file only after verifying the current owner, Run and workspace binding. */
  async readReviewSource(
    context: StoreContext, run: RunRecordData, evidence: EvidenceRecordData,
  ): Promise<string | Uint8Array> {
    assertCanonicalRunId(run.id);
    const db = await this.getDb(context);
    const boundOwner = this.readWebIdFromDatabase(db);
    const caller = this.getWebId(context) ?? (typeof context.webId === 'string' ? context.webId : undefined);
    const root = this.ensurePodBaseUrlCache(context, db);
    if (!boundOwner || !root || (caller !== undefined && caller !== boundOwner)) {
      throw new Error('Review source owner binding is unavailable or changed');
    }
    if (!evidence.source || !evidence.run
      || !this.sameLinkedResourceRef(db, Run, evidence.run, run.id, context)) {
      throw new Error('Review source Evidence does not identify this Run');
    }
    const committed = await this.loadCommittedRun(run.id, context);
    if (!this.sameLinkedResourceRef(db, Run, committed.id, run.id, context)
      || !run.task || !committed.task || !this.sameLinkedResourceRef(db, Task, committed.task, run.task, context, true)
      || !this.sameLinkedResourceRef(db, Thread, committed.thread, run.thread, context)
      || committed.workspace !== run.workspace || committed.runner !== run.runner
      || committed.status !== run.status || committed.updatedAt !== run.updatedAt
      || committed.executionDeviceId !== run.executionDeviceId || committed.executionAttemptId !== run.executionAttemptId
      || (committed.status !== RunStatus.COMPLETED && committed.status !== RunStatus.FAILED && committed.status !== RunStatus.CANCELLED)
      || (evidence.task && !this.sameLinkedResourceRef(db, Task, evidence.task, committed.task, context, true))
      || (evidence.thread && !this.sameLinkedResourceRef(db, Thread, evidence.thread, committed.thread, context))) {
      throw new Error('Review source Run binding is stale or does not match the Evidence');
    }
    assertWorkerSpecificationLocation(evidence.source, committed.workspace, root);
    const representation = await readBoundedRepresentation({ fetch: this.runDocumentFetch(context) }, evidence.source);
    if (representation.status !== 'present' || !representation.text.trim()) {
      throw new Error('Review evidence requires a complete, bounded, versioned workspace text file');
    }
    return representation.text;
  }

  async saveEvidence(context: StoreContext, input: EvidenceInput): Promise<EvidenceRecordData> {
    const db = await this.getDb(context);
    const createdAt = this.toDateValue(input.createdAt) ?? new Date();
    const task = this.normalizeTaskRelationInput(input.task);
    const run = this.normalizeDataRelationInput(input.run);
    const thread = this.normalizeDataRelationInput(input.thread);
    const delivery = this.normalizeDataRelationInput(input.delivery);
    const issue = this.normalizeDataRelationInput(input.issue);
    const about = this.resolveAboutUriInput(input.about, context);

    const templateRow = {
      about,
      task: this.resolveLinkedResourceIri(db, Task, task, context, true),
      run: this.resolveLinkedResourceIri(db, Run, run, context),
      thread: this.resolveLinkedResourceIri(db, Thread, thread, context),
      delivery: this.resolveLinkedResourceIri(db, deliveryResource, delivery, context),
      issue: this.resolveLinkedResourceIri(db, issueResource, issue, context),
      createdAt,
    };
    const id = this.resolveInsertResourceId(evidenceResource, input.id, templateRow, 'ev');

    const values: Record<string, unknown> = {
      id,
      evidenceKind: input.evidenceKind,
      about,
      ...(issue !== undefined ? { issue } : {}),
      ...(task !== undefined ? { task } : {}),
      ...(delivery !== undefined ? { delivery } : {}),
      ...(run !== undefined ? { run } : {}),
      ...(thread !== undefined ? { thread } : {}),
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      ...(input.specification !== undefined ? { specification: input.specification } : {}),
      ...(input.specEtag !== undefined ? { specEtag: input.specEtag } : {}),
      ...(input.specRevision !== undefined ? { specRevision: input.specRevision } : {}),
      ...(input.source !== undefined ? { source: input.source } : {}),
      ...(input.actor !== undefined ? { actor: input.actor } : {}),
      ...(input.outcome !== undefined ? { outcome: input.outcome } : {}),
      ...(input.metadata !== undefined ? { metadata: this.jsonObjectOrNull(input.metadata ?? undefined) } : {}),
      createdAt,
    };

    const insertQuery = db.insert(evidenceResource).values(values);
    if (typeof insertQuery?.execute === 'function') {
      await insertQuery.execute();
    } else {
      await insertQuery;
    }

    await this.invalidateInlineCache(db);
    return this.evidenceRecordToData(values, context);
  }

  async listEvidence(context: StoreContext, filter?: EvidenceListFilter): Promise<EvidenceRecordData[]> {
    const db = await this.getDb(context);
    await this.invalidateInlineCache(db);
    const records = await this.selectAllResourceRows<Record<string, any>>(db, evidenceResource);

    const matched = records.filter((record) => {
      if (filter?.taskId && !this.sameLinkedResourceRef(db, Task, record.task, filter.taskId, context, true)) {
        return false;
      }
      if (filter?.runId && !this.sameLinkedResourceRef(db, Run, record.run, filter.runId, context)) {
        return false;
      }
      if (filter?.threadId && !this.sameLinkedResourceRef(db, Thread, record.thread, filter.threadId, context)) {
        return false;
      }
      return true;
    });

    return matched
      .map((record) => this.evidenceRecordToData(record, context))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id));
  }

  async getEvidence(context: StoreContext, id: string): Promise<EvidenceRecordData | null> {
    const db = await this.getDb(context);
    await this.invalidateInlineCache(db);
    const records = await this.selectAllResourceRows<Record<string, any>>(db, evidenceResource);
    const found = records.find((record) => {
      const recordId = typeof record.id === 'string' && record.id
        ? record.id
        : (typeof record['@id'] === 'string' ? record['@id'] : undefined);
      return this.sameLinkedResourceRef(db, evidenceResource, recordId, id, context);
    });
    return found ? this.evidenceRecordToData(found, context) : null;
  }

  private rejectReviewBindings(input: object): void {
    if ('reviewerRun' in input || 'evidenceDigest' in input) {
      throw new Error('Review bindings require the trusted review projection operation');
    }
  }

  private isCommittedReview(quads: Quad[], iri: string): boolean {
    const protectedPredicates = [reportResource.columns.reviewerRun.options.predicate,
      reportResource.columns.evidenceDigest.options.predicate];
    return quads.some(quad => quad.subject.value === iri && protectedPredicates.includes(quad.predicate.value));
  }

  /**
   * Keep the F-09 URI-array workaround inside the conditional document write.
   * See docs/issues/2026-12-02-drizzle-solid-findbyid-array-and-idp-sp.md.
   */
  private serializeReportValues(
    db: any, id: string, iri: string, values: Record<string, unknown>,
  ): string {
    const { evidence, ...scalarValues } = values;
    const scalar = db.insert(reportResource).values({ id, ...scalarValues }).toSPARQL().query;
    if (!Array.isArray(evidence) || evidence.length === 0) return scalar;
    const relation = `${this.formatSparqlIri(iri)} ${this.formatSparqlIri(reportResource.columns.evidence.options.predicate!)}`;
    const triples = evidence.map(value => `${relation} ${this.formatSparqlIri(String(value))} .`).join('\n');
    return `${scalar}; INSERT DATA { GRAPH ${this.formatSparqlIri(iri.split('#')[0])} { ${triples} } }`;
  }

  private reportInputValues(db: any, context: StoreContext, input: ReportInput): Record<string, unknown> {
    const createdAt = this.toDateValue(input.createdAt) ?? new Date();
    return {
      reportKind: input.reportKind, status: input.status ?? ReportStatus.DRAFT,
      ...(input.outcome !== undefined ? { outcome: input.outcome } : {}),
      about: this.resolveAboutUriInput(input.about, context),
      ...(input.issue !== undefined ? { issue: this.normalizeDataRelationInput(input.issue) } : {}),
      ...(input.task !== undefined ? { task: this.normalizeTaskRelationInput(input.task) } : {}),
      ...(input.delivery !== undefined ? { delivery: this.normalizeDataRelationInput(input.delivery) } : {}),
      ...(input.run !== undefined ? { run: this.normalizeDataRelationInput(input.run) } : {}),
      ...(input.thread !== undefined ? { thread: this.normalizeDataRelationInput(input.thread) } : {}),
      summary: input.summary,
      ...(input.reviewer !== undefined ? { reviewer: input.reviewer } : {}),
      ...(input.actor !== undefined ? { actor: input.actor } : {}),
      ...(input.specification !== undefined ? { specification: input.specification } : {}),
      ...(input.specEtag !== undefined ? { specEtag: input.specEtag } : {}),
      ...(input.specRevision !== undefined ? { specRevision: input.specRevision } : {}),
      ...(input.source !== undefined ? { source: input.source } : {}),
      ...(input.metricFacts !== undefined ? { metricFacts: this.jsonObjectOrNull(input.metricFacts ?? undefined) } : {}),
      ...(input.metadata !== undefined ? { metadata: this.jsonObjectOrNull(input.metadata ?? undefined) } : {}),
      publishedAt: this.toDateValue(input.publishedAt), createdAt,
      updatedAt: this.toDateValue(input.updatedAt) ?? createdAt,
      evidence: this.resolveAndValidateEvidenceIris(db, context, input.evidence ?? []).sort(),
    };
  }

  /** Called only after the control record has conditionally committed the authorized decision. */
  async createReviewReportIfAbsent(context: StoreContext, input: CreateReviewReportInput): Promise<ReportRecordData> {
    if (!isBaseRelativeResourceId(input.id) || !input.id.includes('#') ||
        parsePodResourceRef(reportResource as never, input.id)?.resourceId !== input.id) {
      throw new Error('Review Report requires a complete canonical shared resource id');
    }
    assertCanonicalRunId(input.run);
    assertCanonicalRunId(input.reviewerRun);
    if (input.reportKind !== 'review' || input.status !== ReportStatus.PUBLISHED ||
        input.run === input.reviewerRun || !/^[a-f0-9]{64}$/.test(input.evidenceDigest) ||
        !Array.isArray(input.evidence) || input.evidence.length === 0 || !input.summary.trim()) {
      throw new Error('Review Report requires a published decision, distinct reviewer Run and evidence binding');
    }
    for (const field of ['createdAt', 'updatedAt', 'publishedAt'] as const) {
      if (input[field] !== undefined && input[field] !== null && !this.toDateValue(input[field])) {
        throw new Error('Review Report requires valid explicit timestamps');
      }
    }
    const db = await this.getDb(context);
    const iri = this.resolveLinkedResourceIri(db, reportResource, input.id, context)!;
    if (new URL(iri).href !== iri || this.toResourceRelation(reportResource, iri, context) !== input.id) {
      throw new Error('Review Report identity escaped its canonical Pod binding');
    }
    const values = { ...this.reportInputValues(db, context, input),
      reviewerRun: input.reviewerRun, evidenceDigest: input.evidenceDigest };
    const serialize = (row: Record<string, unknown>) => this.serializeReportValues(db, input.id, iri, row);
    const owns = (subject: Quad['subject']) => subject.termType === 'BlankNode'
      || (subject.termType === 'NamedNode' && (subject.value === iri || subject.value.startsWith(iri + '/')));
    let attempted = false;
    let conflicting = false;
    const authenticatedFetch = this.runDocumentFetch(context);
    const conditionalFetch: typeof fetch = (resource, init) => {
      if (init?.method === 'PUT') attempted = true;
      return authenticatedFetch(resource, init);
    };
    const project = (readOnly: boolean) => updateConditionalResource<ReportRecordData | null>({
      iri, fetch: conditionalFetch, columns: reportResource.columns, allowCreate: true,
      serialize,
      update: quads => {
        const exists = quads.some(quad => quad.subject.termType === 'NamedNode' && quad.subject.value === iri);
        if (!exists && readOnly) return { result: null };
        const expected: Record<string, unknown> = { ...values };
        if (exists) {
          // Omitted timestamps retain the first committed receipt; explicitly supplied revisions must match.
          for (const field of ['createdAt', 'updatedAt', 'publishedAt'] as const) {
            if (input[field] === undefined) {
              expected[field] = this.toDateValue(resourceLiteral(quads, iri, reportResource.columns[field].options.predicate!));
            }
          }
          const serialized = ormInsertQuads(serialize(expected), iri.split('#')[0], owns);
          const key = (term: Quad['subject'] | Quad['object']) => `${term.termType}:${term.value}`;
          const reachable = new Set([`NamedNode:${iri}`]);
          let size = -1;
          while (size !== reachable.size) {
            size = reachable.size;
            for (const quad of quads) {
              if (reachable.has(key(quad.subject)) && (quad.object.termType === 'BlankNode'
                || (quad.object.termType === 'NamedNode' && quad.object.value.startsWith(iri + '/')))) {
                reachable.add(key(quad.object));
              }
            }
          }
          const current = quads.filter(quad => reachable.has(key(quad.subject)));
          if (current.length !== serialized.length || !serialized.every(quad => current.some(value => value.equals(quad)))) {
            conflicting = true;
            throw new Error('Review Report conflict: the stable identity already contains different content');
          }
        }
        const result = this.reportRecordToData({ id: input.id, ...expected }, context);
        return exists ? { result } : { result, values: expected };
      },
    });
    let result: ReportRecordData | null;
    try {
      result = await project(false);
    } catch (error) {
      if (!attempted || conflicting) throw error;
      // An uncertain response gets one exact read, never a second mutation.
      result = await project(true);
      if (!result) throw error;
    }
    if (!result) throw new Error('Review Report projection was not confirmed');
    await this.invalidateInlineCache(db, iri.split('#')[0]);
    return result;
  }

  async saveReport(context: StoreContext, input: ReportInput): Promise<ReportRecordData> {
    this.rejectReviewBindings(input);
    const db = await this.getDb(context);
    const values = this.reportInputValues(db, context, input);
    const templateRow = {
      ...values,
      task: this.resolveLinkedResourceIri(db, Task, values.task as string | undefined, context, true),
      run: this.resolveLinkedResourceIri(db, Run, values.run as string | undefined, context),
      thread: this.resolveLinkedResourceIri(db, Thread, values.thread as string | undefined, context),
      delivery: this.resolveLinkedResourceIri(db, deliveryResource, values.delivery as string | undefined, context),
      issue: this.resolveLinkedResourceIri(db, issueResource, values.issue as string | undefined, context),
    };
    const id = this.resolveInsertResourceId(reportResource, input.id, templateRow, 'report');
    const iri = this.resolveLinkedResourceIri(db, reportResource, id, context)!;
    // A normal save historically only installs evidence links when non-empty.
    const writeValues = { ...values };
    if ((values.evidence as string[]).length === 0) delete writeValues.evidence;
    await updateConditionalResource<void>({
      iri, fetch: this.runDocumentFetch(context), columns: reportResource.columns, allowCreate: true,
      serialize: row => this.serializeReportValues(db, id, iri, row),
      update: quads => {
        if (this.isCommittedReview(quads, iri)) throw new Error('Committed review Reports are protected from ordinary saves');
        return { result: undefined, values: writeValues };
      },
    });
    await this.invalidateInlineCache(db, iri.split('#')[0]);
    return this.reportRecordToData({ id, ...values }, context);
  }

  async listReports(context: StoreContext, filter?: ReportListFilter): Promise<ReportRecordData[]> {
    const db = await this.getDb(context);
    await this.invalidateInlineCache(db);
    // Use `select().from(reportResource)` without `.limit()` to avoid F-01
    // truncation of `reportResource.evidence[]`.
    const records = await this.selectAllResourceRows<Record<string, any>>(db, reportResource);

    const matched = records.filter((record) => {
      if (filter?.taskId && !this.sameLinkedResourceRef(db, Task, record.task, filter.taskId, context, true)) {
        return false;
      }
      if (filter?.runId && !this.sameLinkedResourceRef(db, Run, record.run, filter.runId, context)) {
        return false;
      }
      if (filter?.threadId && !this.sameLinkedResourceRef(db, Thread, record.thread, filter.threadId, context)) {
        return false;
      }
      return true;
    });

    return matched
      .map((record) => this.reportRecordToData(record, context))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id));
  }

  async getReport(context: StoreContext, id: string): Promise<ReportRecordData | null> {
    const db = await this.getDb(context);
    await this.invalidateInlineCache(db);
    // Avoid `db.findById(reportResource, id)` / `.limit(1)` which silently
    // truncates `reportResource.evidence[]` to 1 element under F-01.
    const records = await this.selectAllResourceRows<Record<string, any>>(db, reportResource);
    const found = records.find((record) => {
      const recordId = typeof record.id === 'string' && record.id
        ? record.id
        : (typeof record['@id'] === 'string' ? record['@id'] : undefined);
      return this.sameLinkedResourceRef(db, reportResource, recordId, id, context);
    });
    return found ? this.reportRecordToData(found, context) : null;
  }

  async updateReport(context: StoreContext, id: string, patch: ReportPatch): Promise<ReportRecordData | null> {
    this.rejectReviewBindings(patch);
    const existing = await this.getReport(context, id);
    if (!existing) {
      return null;
    }

    const db = await this.getDb(context);
    const updatedAt = this.toDateValue(patch.updatedAt) ?? new Date();

    const updateValues: Record<string, unknown> = { updatedAt };
    if (patch.reportKind !== undefined) updateValues.reportKind = patch.reportKind;
    if (patch.status !== undefined) updateValues.status = patch.status;
    if (patch.outcome !== undefined) updateValues.outcome = patch.outcome;
    if (patch.about !== undefined) updateValues.about = this.resolveAboutUriInput(patch.about, context);
    if (patch.issue !== undefined) updateValues.issue = patch.issue === null ? null : this.normalizeDataRelationInput(patch.issue);
    if (patch.task !== undefined) updateValues.task = patch.task === null ? null : this.normalizeTaskRelationInput(patch.task);
    if (patch.delivery !== undefined) updateValues.delivery = patch.delivery === null ? null : this.normalizeDataRelationInput(patch.delivery);
    if (patch.run !== undefined) updateValues.run = patch.run === null ? null : this.normalizeDataRelationInput(patch.run);
    if (patch.thread !== undefined) updateValues.thread = patch.thread === null ? null : this.normalizeDataRelationInput(patch.thread);
    if (patch.summary !== undefined) updateValues.summary = patch.summary;
    if (patch.reviewer !== undefined) updateValues.reviewer = patch.reviewer;
    if (patch.actor !== undefined) updateValues.actor = patch.actor;
    if (patch.specification !== undefined) updateValues.specification = patch.specification;
    if (patch.specEtag !== undefined) updateValues.specEtag = patch.specEtag;
    if (patch.specRevision !== undefined) updateValues.specRevision = patch.specRevision;
    if (patch.source !== undefined) updateValues.source = patch.source;
    if (patch.metricFacts !== undefined) updateValues.metricFacts = this.jsonObjectOrNull(patch.metricFacts ?? undefined);
    if (patch.metadata !== undefined) updateValues.metadata = this.jsonObjectOrNull(patch.metadata ?? undefined);
    if (patch.publishedAt !== undefined) updateValues.publishedAt = patch.publishedAt === null ? null : this.toDateValue(patch.publishedAt);

    const hasEvidenceUpdate = patch.evidence !== undefined;
    const validatedEvidenceIris = hasEvidenceUpdate
      ? this.resolveAndValidateEvidenceIris(db, context, patch.evidence ?? [])
      : undefined;
    if (hasEvidenceUpdate) updateValues.evidence = validatedEvidenceIris;
    const iri = this.resolveLinkedResourceIri(db, reportResource, existing.id, context)!;
    const updated = await updateConditionalResource<boolean>({
      iri, fetch: this.runDocumentFetch(context), columns: reportResource.columns, explicitColumnsOnly: true,
      serialize: row => this.serializeReportValues(db, existing.id, iri, row),
      update: quads => {
        if (this.isCommittedReview(quads, iri)) throw new Error('Committed review Reports are protected from ordinary patches');
        if (!quads.some(quad => quad.subject.value === iri)) return { result: false };
        return { result: true, values: updateValues };
      },
    });
    if (!updated) return null;
    await this.invalidateInlineCache(db, iri.split('#')[0]);

    const refreshed = await this.getReport(context, existing.id);
    return refreshed ?? {
      ...existing,
      ...(patch.reportKind !== undefined ? { reportKind: patch.reportKind } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.outcome !== undefined ? { outcome: patch.outcome ?? undefined } : {}),
      ...(patch.about !== undefined ? { about: this.resolveAboutUriInput(patch.about, context) } : {}),
      ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
      ...(patch.reviewer !== undefined ? { reviewer: patch.reviewer ?? undefined } : {}),
      ...(patch.actor !== undefined ? { actor: patch.actor ?? undefined } : {}),
      ...(patch.specification !== undefined ? { specification: patch.specification ?? undefined } : {}),
      ...(patch.specEtag !== undefined ? { specEtag: patch.specEtag ?? undefined } : {}),
      ...(patch.specRevision !== undefined ? { specRevision: patch.specRevision ?? undefined } : {}),
      ...(patch.source !== undefined ? { source: patch.source ?? undefined } : {}),
      ...(patch.metricFacts !== undefined ? { metricFacts: patch.metricFacts ?? undefined } : {}),
      ...(patch.metadata !== undefined ? { metadata: patch.metadata ?? undefined } : {}),
      ...(patch.publishedAt !== undefined ? { publishedAt: this.toDateValue(patch.publishedAt) } : {}),
      ...(hasEvidenceUpdate
        ? {
          evidence: (validatedEvidenceIris ?? [])
            .map((iri) => this.toResourceRelation(evidenceResource, iri, context) ?? iri),
        }
        : {}),
      updatedAt,
    };
  }

  // =========================================================================
  // AI Config Operations (复用 Session 缓存)
  // =========================================================================

  /**
   * AI 配置结果
   */
  public static readonly AiConfigResult = class {
    providerId!: string;
    baseUrl!: string;
    proxyUrl?: string;
    apiKey!: string;
    credentialId!: string;
  };

  /**
   * 从 Pod 获取 AI 配置（Provider + Credential）
   * 复用已缓存的 Session，避免重复登录
   */
  private extractProviderId(provider: string): string {
    const value = provider?.trim();
    if (!value) {
      return '';
    }

    const hashIndex = value.lastIndexOf('#');
    const hashless = hashIndex >= 0 && hashIndex < value.length - 1
      ? value.slice(hashIndex + 1)
      : value;

    const clean = hashless.replace(/\/+$/, '');
    const slashIndex = clean.lastIndexOf('/');
    const tail = slashIndex >= 0 ? clean.slice(slashIndex + 1) : clean;
    const ttlFragmentIndex = tail.lastIndexOf('.ttl#');
    if (ttlFragmentIndex >= 0) {
      return tail.slice(ttlFragmentIndex + '.ttl#'.length);
    }

    if (tail.endsWith('.ttl')) {
      return tail.slice(0, -'.ttl'.length);
    }

    const fragmentIndex = tail.lastIndexOf('#');
    if (fragmentIndex >= 0 && fragmentIndex < tail.length - 1) {
      return tail.slice(fragmentIndex + 1);
    }
    return tail;
  }

  private pushAvailableModel(
    models: any[],
    seenModelIds: Set<string>,
    model: {
      id?: string | null;
      name?: string | null;
      provider?: string | null;
      ownedBy?: string | null;
      contextWindow?: number;
      maxTokens?: number;
    },
  ): void {
    const id = typeof model.id === 'string' ? model.id.trim() : '';
    if (!id || seenModelIds.has(id)) {
      return;
    }

    seenModelIds.add(id);
    const item: Record<string, unknown> = {
      id,
      object: 'model',
    };

    if (typeof model.name === 'string' && model.name.trim()) {
      item.name = model.name.trim();
    }
    if (typeof model.provider === 'string' && model.provider.trim()) {
      item.provider = model.provider.trim();
    }
    if (typeof model.ownedBy === 'string' && model.ownedBy.trim()) {
      item.owned_by = model.ownedBy.trim();
    }
    if (typeof model.contextWindow === 'number' && Number.isFinite(model.contextWindow)) {
      item.context_window = model.contextWindow;
    }
    if (typeof model.maxTokens === 'number' && Number.isFinite(model.maxTokens)) {
      item.max_tokens = model.maxTokens;
    }

    models.push(item);
  }

  private resolvePodResource(context: StoreContext, resource: string): string {
    if (/^https?:\/\//.test(resource)) {
      return resource;
    }
    const podBaseUrl = this.ensurePodBaseUrlCache(context);
    if (!podBaseUrl) {
      throw new Error(`Cannot resolve Pod base URL for resource: ${resource}`);
    }
    return `${podBaseUrl.replace(/\/$/, '')}/${resource.replace(/^\//, '')}`;
  }

  private async findProviderForCredential(db: any, context: StoreContext, providerRef: string): Promise<any | null> {
    const candidates = new Set<string>();
    candidates.add(providerRef);
    if (!/^https?:\/\//.test(providerRef)) {
      candidates.add(this.resolvePodResource(context, providerRef));
    }

    const providerId = normalizeAIConfigProviderId(providerRef);
    if (providerId) {
      candidates.add(providerId);
      candidates.add(`/settings/providers/${providerId}.ttl`);
      candidates.add(this.resolvePodResource(context, `/settings/providers/${providerId}.ttl`));
    }

    for (const candidate of candidates) {
      try {
        const provider = /^https?:\/\//.test(candidate)
          ? await db.findByIri(Provider, candidate)
          : await db.findById(Provider, candidate);
        if (provider) {
          return provider;
        }
      } catch {
        // Try the next canonical form.
      }
    }

    return null;
  }

  private async findConfiguredEmbeddingModel(db: any, providerId: string): Promise<string | undefined> {
    try {
      const config = await db.findById(AIConfig, 'config');
      const raw = typeof config?.embeddingModel === 'string' ? config.embeddingModel : undefined;
      if (!raw?.trim()) {
        return undefined;
      }
      return normalizeAIConfigModelId(raw, providerId) || undefined;
    } catch (error) {
      this.logger.debug(`Failed to read configured embedding model: ${error}`);
      return undefined;
    }
  }

  /**
   * The embedding model this Pod may index with.
   *
   * AI Connections model selection is the allowlist: once a provider has active
   * embedding-typed selections, only those models are usable, and the first one
   * becomes the default when the Pod names none. A provider without an explicit
   * embedding selection keeps the configured model (or the provider default), so
   * existing Pods keep indexing.
   */
  private async resolveEmbeddingModel(db: any, providerId: string): Promise<string | undefined> {
    const configured = await this.findConfiguredEmbeddingModel(db, providerId)
      ?? defaultEmbeddingModelForProvider(providerId);
    const selected = await this.selectedEmbeddingModels(db, providerId);
    if (selected.length === 0) {
      return configured;
    }
    if (!configured) {
      return selected[0];
    }
    return selected.some((model) => model.toLowerCase() === configured.toLowerCase())
      ? configured
      : undefined;
  }

  private async selectedEmbeddingModels(db: any, providerId: string): Promise<string[]> {
    try {
      const rows = await db.select().from(Model) as any[];
      const selected = new Set<string>();
      for (const row of rows) {
        if (!row || String(row.status ?? '') !== 'active') continue;
        if (String(row.modelType ?? '').toLowerCase() !== 'embedding') continue;
        const rowProvider = this.extractProviderId(String(row.isProvidedBy ?? ''));
        if (rowProvider && rowProvider !== providerId) continue;
        const id = this.extractModelId(String(row.id ?? ''));
        if (id) selected.add(id);
      }
      return [...selected];
    } catch (error) {
      this.logger.warn(`Failed to read AI model selections for ${providerId}: ${error}`);
      return [];
    }
  }

  private sortAiCredentialCandidates<T extends AiCredentialCandidate>(credentials: T[]): T[] {
    return [...credentials].sort((left, right) => {
      // A Pod can hold credentials for more than one deployment. Prefer this
      // runtime's own deployment, exactly like the Gateway credential lookup.
      const deploymentDelta = Number(this.isDeploymentCredential(right.id)) - Number(this.isDeploymentCredential(left.id));
      if (deploymentDelta !== 0) {
        return deploymentDelta;
      }

      const defaultDelta = Number(this.isTruthyValue(right.isDefault)) - Number(this.isTruthyValue(left.isDefault));
      if (defaultDelta !== 0) {
        return defaultDelta;
      }

      const leftLastUsedAt = this.timestampValue(left.lastUsedAt);
      const rightLastUsedAt = this.timestampValue(right.lastUsedAt);
      if (leftLastUsedAt !== rightLastUsedAt) {
        return leftLastUsedAt - rightLastUsedAt;
      }

      const leftFailCount = typeof left.failCount === 'number' && Number.isFinite(left.failCount) ? left.failCount : 0;
      const rightFailCount = typeof right.failCount === 'number' && Number.isFinite(right.failCount) ? right.failCount : 0;
      if (leftFailCount !== rightFailCount) {
        return leftFailCount - rightFailCount;
      }

      return normalizeAIConfigResourceId(left.id ?? '')
        .localeCompare(normalizeAIConfigResourceId(right.id ?? ''));
    });
  }

  private isTruthyValue(value: unknown): boolean {
    return value === true || value === 'true' || value === 1 || value === '1';
  }

  private isDeploymentCredential(id: unknown): boolean {
    const deployment = this.deployment?.trim().toLowerCase();
    const value = typeof id === 'string' ? id.trim().toLowerCase() : '';
    return Boolean(deployment && value.startsWith(`${deployment}-`));
  }

  private timestampValue(value: unknown): number {
    if (value instanceof Date) {
      return value.getTime();
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === 'string' && value.trim()) {
      const timestamp = Date.parse(value);
      return Number.isFinite(timestamp) ? timestamp : 0;
    }
    return 0;
  }

  private parseIntegerValue(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === 'string' && value.trim()) {
      const parsed = Number.parseInt(value, 10);
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  }

  private extractModelId(model: string | null | undefined): string | undefined {
    if (!model) {
      return undefined;
    }
    const hashIndex = model.lastIndexOf('#');
    if (hashIndex >= 0 && hashIndex < model.length - 1) {
      return model.slice(hashIndex + 1) || undefined;
    }
    const clean = model.replace(/\/+$/, '');
    const slashIndex = clean.lastIndexOf('/');
    const tail = slashIndex >= 0 ? clean.slice(slashIndex + 1) : clean;
    return tail || undefined;
  }

  private async queryAiConfigFromSettingsSparql(context: StoreContext): Promise<AiConfigSelection | null | undefined> {
    const cachedFetch = this.getCachedFetch(context);
    const podBaseUrl = this.ensurePodBaseUrlCache(context);
    if (!cachedFetch || !podBaseUrl) {
      return null;
    }

    const endpoint = `${podBaseUrl.replace(/\/$/, '')}/settings/-/sparql`;
    const query = `
      PREFIX cred: <https://vocab.xpod.dev/credential#>
      PREFIX ai: <https://vocab.xpod.dev/ai#>
      PREFIX udfs: <https://undefineds.co/ns#>
      SELECT ?cred ?provider ?apiKey ?encryptedSecret ?secretPayload ?storageMode ?metadata ?isDefault ?lastUsedAt ?failCount ?providerBaseUrl ?credentialBaseUrl ?providerProxyUrl ?credentialProxyUrl ?defaultModel ?hasModel
      WHERE {
        ?cred (cred:service|udfs:service) "ai" ;
              (cred:status|udfs:status) "active" .
        OPTIONAL { ?cred (cred:apiKey|udfs:apiKey) ?apiKey . }
        OPTIONAL { ?cred (cred:encryptedSecret|udfs:encryptedSecret) ?encryptedSecret . }
        OPTIONAL { ?cred (cred:secretPayload|udfs:secretPayload) ?secretPayload . }
        OPTIONAL { ?cred (cred:storageMode|udfs:storageMode) ?storageMode . }
        OPTIONAL { ?cred (cred:metadata|udfs:metadata) ?metadata . }
        OPTIONAL { ?cred (cred:provider|udfs:provider) ?provider . }
        OPTIONAL { ?cred (cred:isDefault|udfs:isDefault) ?isDefault . }
        OPTIONAL { ?cred (cred:lastUsedAt|udfs:lastUsedAt) ?lastUsedAt . }
        OPTIONAL { ?cred (cred:failCount|udfs:failCount) ?failCount . }
        OPTIONAL { ?cred (cred:baseUrl|udfs:baseUrl) ?credentialBaseUrl . }
        OPTIONAL { ?cred (cred:proxyUrl|udfs:proxyUrl) ?credentialProxyUrl . }
        OPTIONAL { ?provider (ai:baseUrl|udfs:baseUrl) ?providerBaseUrl . }
        OPTIONAL { ?provider (ai:proxyUrl|udfs:proxyUrl) ?providerProxyUrl . }
        OPTIONAL { ?provider (ai:defaultModel|udfs:defaultModel) ?defaultModel . }
        OPTIONAL { ?provider (ai:hasModel|udfs:hasModel) ?hasModel . }
      }
    `.trim();

    const response = await cachedFetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/sparql-query',
        Accept: 'application/sparql-results+json',
      },
      body: query,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Failed to query settings AI config: ${response.status} ${response.statusText} - ${text}`);
    }

    const json = await response.json() as {
      results?: {
        bindings?: Array<Record<string, { value?: string }>>;
      };
    };

    const credentials = (json.results?.bindings ?? []).map((binding): AiCredentialSparqlCandidate => {
      const credentialIri = this.parseSparqlBindingValue(binding, 'cred') ?? '';
      const providerRef = this.parseSparqlBindingValue(binding, 'provider');
      const metadata = this.parseMetadataValue(this.parseSparqlBindingValue(binding, 'metadata') ?? undefined);
      return {
        id: this.baseRelativeIdFromPodPath(credentialIri, context, '/settings/'),
        credentialIri,
        provider: providerRef,
        providerId: providerRef ? this.extractProviderId(providerRef) : null,
        apiKey: this.parseSparqlBindingValue(binding, 'apiKey'),
        encryptedSecret: this.parseSparqlBindingValue(binding, 'encryptedSecret'),
        secretPayload: this.parseSparqlBindingValue(binding, 'secretPayload'),
        storageMode: this.parseSparqlBindingValue(binding, 'storageMode'),
        enabled: this.credentialEnabledFromMetadata(metadata),
        isDefault: this.parseSparqlBindingValue(binding, 'isDefault'),
        lastUsedAt: this.parseSparqlBindingValue(binding, 'lastUsedAt'),
        failCount: this.parseIntegerValue(this.parseSparqlBindingValue(binding, 'failCount')),
        baseUrl: this.parseSparqlBindingValue(binding, 'providerBaseUrl')
          ?? this.parseSparqlBindingValue(binding, 'credentialBaseUrl'),
        proxyUrl: this.parseSparqlBindingValue(binding, 'providerProxyUrl')
          ?? this.parseSparqlBindingValue(binding, 'credentialProxyUrl'),
        defaultModel: this.parseSparqlBindingValue(binding, 'defaultModel')
          ?? this.parseSparqlBindingValue(binding, 'hasModel'),
      };
    });

    for (const cred of this.sortAiCredentialCandidates(credentials)) {
      if (!cred.provider || !cred.baseUrl || cred.enabled === false) {
        continue;
      }

      const providerId = cred.providerId || this.extractProviderId(cred.provider);
      if (!providerId) {
        continue;
      }

      const secret = await this.resolveCredentialSecret(cred, context, providerId);
      const apiKey = providerTokenFromSecret(secret) ?? cred.apiKey;
      if (!apiKey) {
        continue;
      }

      this.logger.debug(`Using credential ${cred.id} with provider ${providerId}`);
      return {
        providerId,
        baseUrl: cred.baseUrl,
        proxyUrl: cred.proxyUrl || undefined,
        defaultModel: this.extractModelId(cred.defaultModel),
        apiKey,
        credentialId: cred.id!,
        credentialIri: cred.credentialIri || undefined,
      };
    }

    return undefined;
  }

  /**
   * AI Connections stores the secret in `encryptedSecret`; older rows carry a
   * bare `apiKey`. Resolve whichever the row has, so a key entered once is usable
   * by chat and by embedding/indexing alike.
   */
  private async resolveCredentialSecret(
    row: Record<string, unknown>,
    context: StoreContext,
    providerId: string,
  ): Promise<Record<string, unknown> | undefined> {
    const rowIri: unknown = row.credentialIri;
    const credentialIri: string = typeof rowIri === 'string' && rowIri
      ? rowIri
      : this.resolvePodResource(context, `settings/credentials.ttl#${normalizeAIConfigResourceId(String(row.id ?? ''))}`);
    try {
      const secret: Record<string, unknown> | undefined = await this.credentialSecretDecoder(row, {
        webId: typeof context.webId === 'string' ? context.webId : '',
        credentialIri,
        provider: providerId,
      });
      return secret;
    } catch (error) {
      this.logger.warn(`Failed to read AI credential secret ${String(row.id)}: ${error}`);
      return undefined;
    }
  }

  private credentialEnabledFromMetadata(metadata: Record<string, unknown> | undefined): boolean | undefined {
    const enabled = metadata?.enabled;
    return typeof enabled === 'boolean' ? enabled : undefined;
  }

  private parseMetadataValue(value: JsonObjectSource): Record<string, unknown> | undefined {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
    if (typeof value !== 'string' || !value.trim()) {
      return undefined;
    }
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : undefined;
    } catch {
      return undefined;
    }
  }

  async getAiConfig(context: StoreContext): Promise<AiConfigSelection | undefined> {
    const db = await this.getDb(context);
    this.ensurePodBaseUrlCache(context, db);

    try {
      try {
        const sparqlConfig = await this.queryAiConfigFromSettingsSparql(context);
        if (sparqlConfig !== null) {
          return sparqlConfig ?? undefined;
        }
      } catch (error) {
        this.logger.warn(`Failed to read AI config via settings SPARQL, falling back to model tables: ${error}`);
      }

      // 查询活跃的 AI 凭据
      const credentials = await db.select()
        .from(Credential)
        .where(and(
          eq(Credential.service, ServiceType.AI),
          eq(Credential.status, CredentialStatus.ACTIVE),
        ));

      if (credentials.length === 0) {
        return undefined;
      }

      // Select deterministically; RDF document serialization order is not config semantics.
      for (const cred of this.sortAiCredentialCandidates(credentials)) {
        if (!cred.provider) continue;
        if (this.credentialEnabledFromMetadata(this.parseMetadataValue(cred.metadata)) === false) continue;

        const provider = await this.findProviderForCredential(db, context, cred.provider);
        if (!provider) continue;

        const providerId = this.extractProviderId(provider.id || cred.provider);
        const baseUrl = provider.baseUrl || defaultBaseUrlForProvider(providerId);
        if (!baseUrl) continue;

        const credentialIri = resolvePodResourceIriForDatabase(db, Credential, cred.id);
        const secret = await this.resolveCredentialSecret({ ...cred, credentialIri }, context, providerId);
        const apiKey = providerTokenFromSecret(secret);
        if (!apiKey) continue;

        const defaultModelRef = provider.defaultModel ?? provider.hasModel;
        const defaultModel = defaultModelRef
          ? (await db.findByIri(Model, defaultModelRef))?.id ?? undefined
          : undefined;

        const embeddingModel = await this.resolveEmbeddingModel(db, providerId);
        this.logger.debug(`Using credential ${cred.id} with provider ${providerId}`);

        return {
          providerId,
          baseUrl,
          proxyUrl: provider.proxyUrl || undefined,
          defaultModel,
          embeddingModel,
          apiKey,
          credentialId: cred.id!,
          credentialIri: credentialIri ?? undefined,
        };
      }

      return undefined;
    } catch (error) {
      this.logger.warn(`Failed to read AI config from Pod: ${error}`);
      return undefined;
    }
  }

  async getReaderConfig(context: StoreContext, preferredProviderId = 'paddleocr'): Promise<ReaderAiConfig | undefined> {
    const db = await this.getDb(context);
    try {
      const [providers, models, credentials] = await Promise.all([
        db.select().from(Provider),
        db.select().from(Model),
        db.select().from(Credential).where(and(
          eq(Credential.service, ServiceType.AI),
          eq(Credential.status, CredentialStatus.ACTIVE),
        )),
      ]);

      return selectReaderAiConfig({
        providers,
        models,
        credentials,
        preferredProviderId,
      });
    } catch (error) {
      this.logger.warn(`Failed to read reader AI config from Pod: ${error}`);
      return undefined;
    }
  }

  async listAvailableModels(context: StoreContext): Promise<any[]> {
    const db = await this.getDb(context);
    const config = await this.getAiConfig(context);
    if (!config) {
      return [];
    }

    const models: any[] = [];
    const seenModelIds = new Set<string>();
    const providerByKey = new Map<string, any>();
    let providerDisplayName = config.providerId;

    try {
      const providers = await db.select().from(Provider) as any[];
      for (const provider of providers) {
        const uri = typeof provider?.['@id'] === 'string' ? provider['@id'] : undefined;
        if (uri) {
          providerByKey.set(uri, provider);
        }
        if (typeof provider?.id === 'string' && provider.id) {
          providerByKey.set(provider.id, provider);
          providerByKey.set(this.extractProviderId(provider.id), provider);
        }
      }

      const currentProvider = providerByKey.get(config.providerId)
        ?? providers.find((provider: any) => provider?.baseUrl === config.baseUrl);
      if (typeof currentProvider?.displayName === 'string' && currentProvider.displayName.trim()) {
        providerDisplayName = currentProvider.displayName.trim();
      }
    } catch (error) {
      this.logger.warn(`Failed to load providers for model listing: ${error}`);
    }

    try {
      const podModels = await db.select().from(Model) as any[];
      for (const model of podModels) {
        const providerRef = typeof model?.isProvidedBy === 'string' ? model.isProvidedBy : '';
        const modelProvider = providerByKey.get(providerRef)
          ?? providerByKey.get(this.extractProviderId(providerRef));
        const modelProviderId = typeof modelProvider?.id === 'string' && modelProvider.id
          ? modelProvider.id
          : this.extractProviderId(providerRef);

        if (modelProviderId && modelProviderId !== config.providerId && model.id !== config.defaultModel) {
          continue;
        }

        this.pushAvailableModel(models, seenModelIds, {
          id: model.id,
          name: model.displayName || model.id,
          provider: modelProviderId || config.providerId,
          ownedBy: modelProvider?.displayName || providerDisplayName,
          contextWindow: typeof model.contextLength === 'number' ? model.contextLength : undefined,
          maxTokens: typeof model.maxOutputTokens === 'number' ? model.maxOutputTokens : undefined,
        });
      }
    } catch (error) {
      this.logger.warn(`Failed to load Pod models for ${config.providerId}: ${error}`);
    }

    if (config.defaultModel && !seenModelIds.has(config.defaultModel)) {
      this.pushAvailableModel(models, seenModelIds, {
        id: config.defaultModel,
        name: config.defaultModel,
        provider: config.providerId,
        ownedBy: providerDisplayName,
      });
    }

    return models;
  }

  /**
   * 更新凭据状态（如 429 限流）
   * 复用已缓存的 Session
   */
  async updateCredentialStatus(
    context: StoreContext,
    credentialId: string,
    status: CredentialStatus,
    options?: { rateLimitResetAt?: Date; incrementFailCount?: boolean },
  ): Promise<void> {
    const db = await this.getDb(context);
    try {
      const updateData: Record<string, any> = { status };

      if (options?.rateLimitResetAt) {
        updateData.rateLimitResetAt = options.rateLimitResetAt;
      }

      // 如果需要递增 failCount，先查询当前值
      if (options?.incrementFailCount) {
        const currentCred = await db.findById(Credential, credentialId);
        if (currentCred) {
          updateData.failCount = (currentCred.failCount ?? 0) + 1;
        }
      }

      await db.updateById(Credential, credentialId, updateData);

      this.logger.info(`Credential ${credentialId} status updated to ${status}`);
    } catch (error) {
      this.logger.error(`Failed to update credential ${credentialId}: ${error}`);
    }
  }

  /**
   * 记录凭据使用成功（重置 failCount，更新 lastUsedAt）
   */
  async recordCredentialSuccess(context: StoreContext, credentialId: string): Promise<void> {
    const db = await this.getDb(context);
    try {
      await db.updateById(Credential, credentialId, {
        lastUsedAt: new Date(),
        failCount: 0,
        status: CredentialStatus.ACTIVE,
        rateLimitResetAt: undefined,
      });
    } catch (error) {
      this.logger.debug(`Failed to record credential success: ${error}`);
    }
  }

}

/**
 * Read one exact linked Run relation. The ORM serializes links as IRIs.
 */
function readRunRelation(
  quads: Parameters<typeof resourceLiteral>[0], iri: string, predicate: string,
): string | undefined {
  const values = quads.filter(quad => quad.subject.termType === 'NamedNode' && quad.subject.value === iri
    && quad.predicate.value === predicate);
  if (values.length > 1 || values.some(quad => quad.object.termType !== 'NamedNode')) {
    throw new Error('Ambiguous Run relation');
  }
  return values[0]?.object.value;
}
