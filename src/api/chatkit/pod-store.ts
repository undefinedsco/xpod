import {
  approvalResource,
  sessionResource,
  deliveryResource,
  evidenceResource,
  issueResource,
  reportResource,
  ReportStatus,
  type ApprovalRow,
  type ApprovalInsert,
  type SessionInsert,
} from '@undefineds.co/models';
import { DEFAULT_TASK_AGENT } from '../tasks/TaskAgentBinding';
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
import { drizzle, eq, and, asc, parsePodResourceRef, renderDefaultIdTemplate } from '@undefineds.co/drizzle-solid';
import { getLoggerFor } from 'global-logger-factory';
import type {
  ChatKitStore,
  ClientToolContinuationClaim,
  EvidenceInput,
  EvidenceListFilter,
  EvidenceRecordData,
  ReportInput,
  ReportListFilter,
  ReportPatch,
  ReportRecordData,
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
import { generateId, getThreadIdFromRef, getThreadParent, nowTimestamp } from './types';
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
import { updateConditionalResource, resourceLiteral } from '../runs/ConditionalResourceDocument';
import { mergeRunCancellation, type PersistedRunState } from '../runs/RunStateMerge';
import {
  buildRunResourceId,
  buildRunStepResourceId,
  canClaimRun,
  extractResourceLocalId,
  isBaseRelativeResourceId,
  isRunResourceId,
  isRunStaleAt,
  resolveDataResource as expandDataResource,
  type RunListOptions,
  type RunRecordData,
  type RunStepRecordData,
  type RunStore,
} from '../runs/store';
import {
  Task,
  type TaskRecord,
} from '../tasks/schema';
import {
  buildTaskResourceId,
  resolveTaskResource as expandTaskResource,
  type TaskListOptions,
  type TaskRecordData,
  type TaskStore,
} from '../tasks/store';
import {
  TASK_AUTH_CREDENTIAL_SERVICE,
  type TaskAuthBindingRepository,
  type TaskAuthBindingSnapshot,
} from '../tasks/TaskAuthBinding';
import type { AuthContext } from '../auth/AuthContext';
import { CALLER_POD_ACCESS_UNAVAILABLE } from '../ai-gateway/auth/CallerPodAccess';
import { podAccessError, type PodAccessFetchProvider, type PodAccessRequestContext } from '../ai-gateway/pod/OwnerPodAccess';
import type { PodBaseUrlResolver } from '../ai-gateway/pod/PodBaseUrlResolver';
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
  id: string;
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
  private readonly podAccess?: PodAccessFetchProvider;
  private readonly podBaseUrlResolver?: PodBaseUrlResolver;
  private readonly serverGroupReconcilerService?: ServerGroupReconcilerService;
  private readonly credentialSecretDecoder: AiCredentialSecretDecoder;
  private readonly deployment?: string;

  /** 默认 Chat 容器 ID */
  private static readonly DEFAULT_CHAT_ID = 'default';

  public constructor(options: PodChatKitStoreOptions) {
    this.podAccess = options.podAccess;
    this.podBaseUrlResolver = options.podBaseUrlResolver;
    this.credentialSecretDecoder = options.credentialSecretDecoder ?? defaultAiCredentialSecretDecoder;
    this.deployment = options.deployment;
    this.serverGroupReconcilerService = options.serverGroupReconcilerService;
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
      this.logger.debug('Using cached db from context');
      return cachedDb;
    }

    // A single request fans out with Promise.all (for example `GET /api/tasks`); without an
    // in-flight guard each concurrent caller would resolve the same credential and open its own
    // Pod database. The promise is bound to this request's context and cleared once settled, so
    // it never outlives the request or crosses credentials.
    const inFlight = (context as any)._cachedDbPromise as Promise<any> | undefined;
    if (inFlight) {
      return inFlight;
    }

    const opening = this.openDb(context);
    (context as any)._cachedDbPromise = opening;
    try {
      return await opening;
    } finally {
      if ((context as any)._cachedDbPromise === opening) {
        delete (context as any)._cachedDbPromise;
      }
    }
  }

  private async openDb(context: StoreContext): Promise<any> {
    const auth = context.auth as AuthContext | undefined;

    if (!auth || !isSolidAuth(auth) || !auth.webId) {
      this.logger.warn('No valid solid auth in context, cannot access Pod');
      throw new Error(CALLER_POD_ACCESS_UNAVAILABLE);
    }

    // One credential path for every caller: the owner's own Pod key, exchanged for a
    // token this process can prove, or the caller's reusable token. Unattended work carries a
    // task-layer grant, which is forwarded so the Pod fetch is bound to that exact grant.
    const taskCredential = (context as { taskCredential?: PodAccessRequestContext['taskCredential'] }).taskCredential;
    let podFetch: typeof fetch | undefined;
    try {
      podFetch = await this.podAccess?.getPodFetch(auth.webId, {
        auth,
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

    const podBaseUrl = this.readExplicitPodBaseUrl(context)
      ?? this.normalizePodBaseUrl(await this.podBaseUrlResolver?.(auth.webId));
    if (!podBaseUrl) {
      throw new Error('Authoritative Pod storage binding unavailable');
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

    (context as any)._cachedDb = db;
    (context as any)._cachedFetch = podFetch;
    (context as any)._cachedWebId = auth.webId;
    (context as any)._cachedAuth = this.podCredentialBinding(context);
    this.ensurePodBaseUrlCache(context, db);
    return db;
  }

  /** Stable identity of the credential binding behind a cached database, without secrets. */
  private podCredentialBinding(context: StoreContext): string {
    const auth = context.auth as AuthContext | undefined;
    const task = (context as { taskCredential?: PodAccessRequestContext['taskCredential'] }).taskCredential;
    return JSON.stringify({
      webId: auth && isSolidAuth(auth) ? auth.webId : null,
      clientId: auth && isSolidAuth(auth) ? auth.clientId ?? null : null,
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

  private parseTaskAuthBinding(value: unknown): TaskAuthBindingSnapshot | undefined {
    if (!value || typeof value !== 'object') {
      return undefined;
    }
    const candidate = value as Partial<TaskAuthBindingSnapshot>;
    if (
      typeof candidate.id !== 'string'
      || typeof candidate.kind !== 'string'
      || typeof candidate.webId !== 'string'
      || typeof candidate.clientId !== 'string'
      || typeof candidate.status !== 'string'
      || typeof candidate.createdAt !== 'number'
    ) {
      return undefined;
    }
    return {
      id: candidate.id,
      kind: candidate.kind as TaskAuthBindingSnapshot['kind'],
      webId: candidate.webId,
      clientId: candidate.clientId,
      displayName: typeof candidate.displayName === 'string' ? candidate.displayName : undefined,
      status: candidate.status as TaskAuthBindingSnapshot['status'],
      createdAt: candidate.createdAt,
      expiresAt: typeof candidate.expiresAt === 'number' ? candidate.expiresAt : undefined,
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
    return {
      id: record.id || '',
      task: this.toResourceRelation(Task, record.task, context),
      delivery: this.toResourceRelation(deliveryResource, record.delivery, context),
      trigger: record.trigger || undefined,
      input: record.input || undefined,
      thread: this.toResourceRelation(Thread, record.thread, context) ?? '',
      workspace: record.workspace || '',
      status: (record.status || 'queued') as RunRecordData['status'],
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
      title: record.title || undefined,
      prompt: record.instruction || record.prompt || '',
      // Legacy scheduled tasks predate assignedTo; their binding identifies the default agent.
      assignedTo: record.assignedTo || (this.parseTaskAuthBinding(metadata?.authBinding) ? DEFAULT_TASK_AGENT.iri : undefined),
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
      authBinding: this.parseTaskAuthBinding(metadata?.authBinding),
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

  generateThreadId(_context: StoreContext): string {
    return this.generateThreadResourceId({
      key: generateId('thread'),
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
      // Update
      await db.updateByIri(Thread, threadResource, {
        parent: parent.parent,
        title: thread.title || null,
        status: this.statusToString(thread.status),
        workspace: thread.workspace || null,
        metadata: metadataObject,
        updatedAt: now,
      });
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
    const resolvedThread = await this.resolveThreadRef(thread, context);
    const db = await this.getDb(context);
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
      const resolvedThread = await this.resolveThreadRef(thread, context);
      const messages = await this.selectMessagesForThread(thread, context);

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

  async loadItem(thread: ThreadRef, itemId: string, context: StoreContext): Promise<ThreadItem> {
    const db = await this.getDb(context);
    const resolvedThread = await this.resolveThreadRef(thread, context);
    const messages = (await this.selectMessagesForThread(thread, context))
      .filter((message) => message.id === itemId);

    if (messages.length === 0) {
      throw new Error(`Item not found: ${itemId}`);
    }

    return this.messageRecordToItem(messages[0], resolvedThread.threadId);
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

  async saveRun(run: RunRecordData, context: StoreContext): Promise<void> {
    const db = await this.getDb(context);
    run.id = buildRunResourceId(run);
    const existing = await db.findById(Run, run.id) as RunRecord | null;
    if (!existing) {
      await db.insert(Run).values({ id: run.id, ...this.runValues(run) });
      return;
    }
    const merged = await this.updateRunDocument(run, context);
    Object.assign(run, merged);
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
      update: quads => {
        const scalar = (
          field:
            | 'status'
            | 'cancelRequestedAt'
            | 'completedAt'
            | 'updatedAt'
            | 'leaseOwner'
            | 'leaseExpiresAt'
            | 'heartbeatAt'
            | 'startedAt'
            | 'createdAt'
            | 'error',
        ) => resourceLiteral(quads, iri, Run.columns[field].options.predicate!);
        const status = scalar('status');
        if (!status || !Object.values(RunStatus).includes(status as RunRecordData['status'])) throw new Error('Run has invalid persisted status');
        const timestamp = (
          field:
            | 'cancelRequestedAt'
            | 'completedAt'
            | 'updatedAt'
            | 'leaseExpiresAt'
            | 'heartbeatAt'
            | 'startedAt'
            | 'createdAt',
        ) => {
          const value = scalar(field);
          if (value === undefined) return undefined;
          const parsed = Date.parse(value) / 1000;
          if (!Number.isFinite(parsed)) throw new Error('Run has invalid persisted timestamp');
          return parsed;
        };
        const current: PersistedRunState = {
          status: status as RunRecordData['status'],
          cancelRequestedAt: timestamp('cancelRequestedAt'),
          completedAt: timestamp('completedAt'),
          updatedAt: timestamp('updatedAt') ?? run.updatedAt,
          leaseOwner: scalar('leaseOwner'),
          leaseExpiresAt: timestamp('leaseExpiresAt'),
          heartbeatAt: timestamp('heartbeatAt'),
          startedAt: timestamp('startedAt'),
          createdAt: timestamp('createdAt') ?? run.createdAt,
          error: scalar('error'),
        };
        if (guard && !guard(current)) return { result: undefined };
        const proposed = prepare ? prepare(run, current) : run;
        const result = mergeRunCancellation(proposed, current);
        return { result, values: this.runValues(result) };
      },
    });
  }

  private runDocumentFetch(context: StoreContext): typeof fetch {
    const authenticatedFetch = context._cachedFetch as typeof fetch | undefined;
    if (!authenticatedFetch) throw new Error('Run conditional writes require authenticated Pod access');
    return authenticatedFetch;
  }

  private runValues(run: RunRecordData): Record<string, unknown> {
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
      metadata: this.jsonObjectOrNull(run.metadata),
      createdAt: this.timestampToIso(run.createdAt) ?? new Date().toISOString(),
      startedAt: this.timestampToIso(run.startedAt),
      completedAt: this.timestampToIso(run.completedAt),
      updatedAt: this.timestampToIso(run.updatedAt) ?? new Date().toISOString(),
    };
  }

  async loadRun(id: string, context: StoreContext): Promise<RunRecordData> {
    const db = await this.getDb(context);
    const record = await db.findById(Run, id) as RunRecord | null;
    if (!record) {
      throw new Error(`Run not found: ${id}`);
    }
    return this.runRecordToData(record, context);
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

  async readTaskApproval(iri: string, context: StoreContext): Promise<ApprovalRow | null> {
    const db = await this.getDb(context);
    const podBase = this.ensurePodBaseUrlCache(context);
    if (!podBase || !iri.startsWith(`${podBase.replace(/\/$/, '')}/.data/approvals/`)) {
      throw new Error('Approval must belong to the current Pod');
    }
    const approval = await db.findByIri(approvalResource, iri) as ApprovalRow | null;
    return approval ? { ...approval, thread: this.toResourceRelation(Thread, approval.thread, context) ?? approval.thread } : null;
  }

  async saveTask(task: TaskRecordData, context: StoreContext): Promise<void> {
    const db = await this.getDb(context);
    task.id = buildTaskResourceId(task.id);
    await this.invalidateInlineCache(db);
    const existing = await db.findById(Task, task.id) as TaskRecord | null;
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
    const values = {
      title: task.title || null,
      assignedTo: task.assignedTo || null,
      source: task.source || null,
      dueAt: this.timestampToIso(task.dueAt) ?? null,
      completedAt: this.timestampToIso(task.completedAt) ?? null,
      notes: task.notes || null,
      priority: task.priority || null,
      instruction: task.prompt,
      prompt: task.prompt,
      workspace: task.workspace,
      status: task.status,
      metadata: this.jsonObjectOrNull(metadata),
      createdAt: this.timestampToIso(task.createdAt) ?? new Date().toISOString(),
      updatedAt: this.timestampToIso(task.updatedAt) ?? new Date().toISOString(),
    };

    if (existing) {
      await db.updateById(Task, task.id, values);
      await this.invalidateInlineCache(db);
      return;
    }

    await db.insert(Task).values({
      id: task.id,
      ...values,
    });
    await this.invalidateInlineCache(db);
  }

  async loadTask(taskId: string, context: StoreContext): Promise<TaskRecordData> {
    const db = await this.getDb(context);
    await this.invalidateInlineCache(db);
    const record = await db.findById(Task, taskId) as TaskRecord | null;
    if (!record) {
      throw new Error(`Task not found: ${taskId}`);
    }
    return this.hydrateTaskThread(this.taskRecordToData(record, context), context);
  }

  async listTasks(options: TaskListOptions, context: StoreContext): Promise<TaskRecordData[]> {
    const db = await this.getDb(context);
    await this.invalidateInlineCache(db);
    const records = await db.select().from(Task) as TaskRecord[];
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

  /** Thread owns its Task parent relation; do not put the shared link in adapter metadata. */
  private async hydrateTaskThread(task: TaskRecordData, context: StoreContext): Promise<TaskRecordData> {
    if (task.thread || !task.authBinding) return task;
    const db = await this.getDb(context);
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

  private resolvePodFetchForDatabase(context: StoreContext, db: any): typeof fetch | undefined {
    const cachedFetch = this.getCachedFetch(context);
    if (cachedFetch) {
      return cachedFetch;
    }
    const dialectFetch = db?.getDialect?.()?.getFetch?.();
    if (typeof dialectFetch === 'function') {
      return dialectFetch;
    }
    const sessionFetch = db?.getSession?.()?.fetch ?? db?.session?.fetch;
    if (typeof sessionFetch === 'function') {
      return sessionFetch;
    }
    return undefined;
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

  /**
   * Persist `reportResource.evidence[]` as RDF NamedNode triples via a minimal
   * `application/sparql-update` PATCH.
   *
   * Workaround for F-09 (`@undefineds.co/drizzle-solid@0.3.25` collapses URI
   * `.array()` columns into a single escaped string literal in `insert()` and
   * `updateById()`, see docs/issues/2026-12-02-drizzle-solid-findbyid-array-and-idp-sp.md).
   */
  private async persistReportEvidenceLinks(
    db: any,
    podFetch: typeof fetch,
    context: StoreContext,
    reportId: string,
    validatedEvidenceIris: string[],
  ): Promise<void> {
    const predicate = reportResource.columns.evidence.options.predicate;
    if (!predicate) {
      throw new Error('reportResource.evidence predicate is missing');
    }
    const subject = this.resolveLinkedResourceIri(db, reportResource, reportId, context);
    if (!subject) {
      throw new Error(`Cannot resolve report subject IRI for id: ${reportId}`);
    }

    const relation = `${this.formatSparqlIri(subject)} ${this.formatSparqlIri(predicate)}`;
    const insertTriples = validatedEvidenceIris.map((iri) => `${relation} ${this.formatSparqlIri(iri)} .`).join('\n');
    const operations = [
      `DELETE WHERE { ${relation} ?previous . }`,
      ...(insertTriples ? [`INSERT DATA { ${insertTriples} }`] : []),
    ];

    const documentUrl = subject.split('#', 1)[0]!;
    const response = await podFetch(documentUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/sparql-update' },
      body: operations.join(';\n'),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Failed to persist report evidence links: ${response.status} ${response.statusText} - ${text}`);
    }

    await this.invalidateInlineCache(db, documentUrl);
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
      reviewer: typeof record.reviewer === 'string' ? record.reviewer : undefined,
      actor: typeof record.actor === 'string' ? record.actor : undefined,
      source: typeof record.source === 'string' ? record.source : undefined,
      metricFacts: this.parseInlineObject(record.metricFacts),
      metadata: this.parseInlineObject(record.metadata),
      createdAt: this.toDateValue(record.createdAt) ?? new Date(),
      publishedAt: this.toDateValue(record.publishedAt),
      updatedAt: this.toDateValue(record.updatedAt) ?? this.toDateValue(record.createdAt) ?? new Date(),
    };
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

  async saveReport(context: StoreContext, input: ReportInput): Promise<ReportRecordData> {
    const db = await this.getDb(context);
    const createdAt = this.toDateValue(input.createdAt) ?? new Date();
    const updatedAt = this.toDateValue(input.updatedAt) ?? createdAt;
    const publishedAt = this.toDateValue(input.publishedAt);
    const task = this.normalizeTaskRelationInput(input.task);
    const run = this.normalizeDataRelationInput(input.run);
    const thread = this.normalizeDataRelationInput(input.thread);
    const delivery = this.normalizeDataRelationInput(input.delivery);
    const issue = this.normalizeDataRelationInput(input.issue);
    const about = this.resolveAboutUriInput(input.about, context);
    const evidenceRefs = Array.isArray(input.evidence) ? input.evidence : [];
    const validatedEvidenceIris = this.resolveAndValidateEvidenceIris(db, context, evidenceRefs);

    const templateRow = {
      about,
      task: this.resolveLinkedResourceIri(db, Task, task, context, true),
      run: this.resolveLinkedResourceIri(db, Run, run, context),
      thread: this.resolveLinkedResourceIri(db, Thread, thread, context),
      delivery: this.resolveLinkedResourceIri(db, deliveryResource, delivery, context),
      issue: this.resolveLinkedResourceIri(db, issueResource, issue, context),
      createdAt,
    };
    const id = this.resolveInsertResourceId(reportResource, input.id, templateRow, 'report');

    const podFetch = this.resolvePodFetchForDatabase(context, db);
    const values: Record<string, unknown> = {
      id,
      reportKind: input.reportKind,
      status: input.status ?? ReportStatus.DRAFT,
      ...(input.outcome !== undefined ? { outcome: input.outcome } : {}),
      about,
      ...(issue !== undefined ? { issue } : {}),
      ...(task !== undefined ? { task } : {}),
      ...(delivery !== undefined ? { delivery } : {}),
      ...(run !== undefined ? { run } : {}),
      ...(thread !== undefined ? { thread } : {}),
      summary: input.summary,
      ...(input.reviewer !== undefined ? { reviewer: input.reviewer } : {}),
      ...(input.actor !== undefined ? { actor: input.actor } : {}),
      ...(input.source !== undefined ? { source: input.source } : {}),
      ...(input.metricFacts !== undefined ? { metricFacts: this.jsonObjectOrNull(input.metricFacts ?? undefined) } : {}),
      ...(input.metadata !== undefined ? { metadata: this.jsonObjectOrNull(input.metadata ?? undefined) } : {}),
      createdAt,
      ...(publishedAt !== undefined ? { publishedAt } : {}),
      updatedAt,
    };

    if (!podFetch && validatedEvidenceIris.length > 0) {
      values.evidence = validatedEvidenceIris;
    }

    const insertQuery = db.insert(reportResource).values(values);
    if (typeof insertQuery?.execute === 'function') {
      await insertQuery.execute();
    } else {
      await insertQuery;
    }

    if (podFetch && validatedEvidenceIris.length > 0) {
      await this.persistReportEvidenceLinks(db, podFetch, context, id, validatedEvidenceIris);
    } else {
      await this.invalidateInlineCache(db);
    }

    return this.reportRecordToData({
      ...values,
      evidence: validatedEvidenceIris,
    }, context);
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
    const existing = await this.getReport(context, id);
    if (!existing) {
      return null;
    }

    const db = await this.getDb(context);
    const podFetch = this.resolvePodFetchForDatabase(context, db);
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
    if (patch.source !== undefined) updateValues.source = patch.source;
    if (patch.metricFacts !== undefined) updateValues.metricFacts = this.jsonObjectOrNull(patch.metricFacts ?? undefined);
    if (patch.metadata !== undefined) updateValues.metadata = this.jsonObjectOrNull(patch.metadata ?? undefined);
    if (patch.publishedAt !== undefined) updateValues.publishedAt = patch.publishedAt === null ? null : this.toDateValue(patch.publishedAt);

    const hasEvidenceUpdate = patch.evidence !== undefined;
    const validatedEvidenceIris = hasEvidenceUpdate
      ? this.resolveAndValidateEvidenceIris(db, context, patch.evidence ?? [])
      : undefined;
    if (!podFetch && hasEvidenceUpdate) {
      updateValues.evidence = validatedEvidenceIris;
    }

    await db.updateById(reportResource, existing.id, updateValues);

    if (podFetch && hasEvidenceUpdate) {
      await this.persistReportEvidenceLinks(db, podFetch, context, existing.id, validatedEvidenceIris ?? []);
    } else {
      await this.invalidateInlineCache(db);
    }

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

  async getAiConfig(context: StoreContext): Promise<{
    providerId: string;
    baseUrl: string;
    proxyUrl?: string;
    defaultModel?: string;
    embeddingModel?: string;
    apiKey: string;
    credentialId: string;
  } | undefined> {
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

        const secret = await this.resolveCredentialSecret({ ...cred, credentialIri: cred.id }, context, providerId);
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
