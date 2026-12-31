import type { ApprovalDetail } from './ApprovalRequestDetail';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getLoggerFor } from 'global-logger-factory';
import { getSqliteRuntime, type SqliteDatabase } from '../../storage/SqliteRuntime';
import { normalizeVerifiedPodRoot, resolveOwnerPodBaseUrl, type PodBaseUrlResolver } from '../ai-gateway/pod/PodBaseUrlResolver';
import type { AuthContext } from '../auth/AuthContext';
import type { PodChatKitStore } from '../chatkit/pod-store';
import type { StoreContext } from '../chatkit/store';
import { resolveTaskResource, taskExecutionDevice, type TaskRecordData } from '../tasks/store';
import type { TaskServiceOptions } from '../tasks/TaskService';
import { LocalTaskEventStore, type LocalTaskEventInput, type TaskEventReference } from '../tasks/LocalTaskEventStore';
import type { AgentRuntimeRegistry } from './AgentRuntimeRegistry';
import { parseRunnerReference, type AcpConcurrencySnapshot, type AcpRunnerType, type DeviceTaskExecutors } from './AgentRuntimeTypes';
import type { AcpSessionHistoryReadResult } from './AcpSessionHistoryReplay';
import {
  LocalAcpRunDevice,
  MAX_CONCURRENT_ACP_RUNS_LIMIT,
  MIN_CONCURRENT_ACP_RUNS,
  normalizeMaxConcurrentAcpRuns,
  resolveDefaultMaxConcurrentAcpRuns,
  type LocalAcpRunDeviceOptions,
} from './LocalAcpRunDevice';
import type { NativeLoginSession } from './NativeLoginSession';
import type { ScheduledLocalRunTransport } from './LocalRunDelivery';
import { acceptScheduledLocalRun, type EventLocalRunReference, type ScheduledLocalRunReceipt } from './ScheduledLocalRun';
import type { TaskAgentBinding } from '../tasks/TaskAgentBinding';
import { DEFAULT_TASK_AGENT } from '../tasks/TaskAgentBinding';
import { LocalStorageLockBusyError } from './PiDurableStorageLock';
import { runExecutionScopeKey, type RunProjectionScope } from './RunProjectionOutbox';

export function nativeAcpDeviceStorageRoot(reviewRoot: string): string {
  return path.join(reviewRoot, 'native-acp');
}

export function nativeAcpScopeStorageDirectory(storageRoot: string, scope: RunProjectionScope): string {
  return path.join(storageRoot, createHash('sha256').update(runExecutionScopeKey(scope)).digest('hex'));
}

/** Program-owned registry and access verifier supplied by the approved local installation. */
export interface LocalAcpInstallation {
  registry: Pick<AgentRuntimeRegistry, 'start' | 'hasProbedRuntime'> &
    Partial<Pick<AgentRuntimeRegistry, 'taskExecutorStatuses' | 'hasRestorableRuntime'>>;
  resolveContext(scope: RunProjectionScope, signal: AbortSignal): Promise<StoreContext | undefined>;
  authorizeTaskWorkspace?(input: { scope: RunProjectionScope; workspace: string; executor: AcpRunnerType; signal: AbortSignal }): Promise<boolean>;
  taskWorkspaces?(scope: RunProjectionScope, signal: AbortSignal): Promise<NonNullable<DeviceTaskExecutors['workspaces']>>;
  enabledExecutors?(scope: RunProjectionScope, signal: AbortSignal): Promise<readonly AcpRunnerType[]>;
  /** Device-local authority. A Pod/network interruption is not a revocation. */
  verifyExecution?(input: { scope: RunProjectionScope; workspace: string; executor: AcpRunnerType; signal: AbortSignal }): Promise<boolean>;
  hasNativeSession?(input: {
    scope: RunProjectionScope; workspace: string; executor: AcpRunnerType; threadId: string;
    runId: string; attemptId: string; signal: AbortSignal;
  }): Promise<boolean>;
  readSessionHistory?(input: {
    scope: RunProjectionScope; workspace: string; executor: AcpRunnerType; threadId: string;
    runId: string; attemptId: string; signal: AbortSignal;
  }): Promise<AcpSessionHistoryReadResult>;
  /** The named account the approved workspace signs in with. Undefined for the default account. */
  loginAccount?(input: {
    scope: RunProjectionScope; workspace: string; executor: AcpRunnerType; threadId: string;
    runId: string; attemptId: string; signal: AbortSignal;
  }): Promise<string | undefined>;
  /** Starts the official login in the approved workspace's native home. Undefined without a verified remote login. */
  openLogin?(input: {
    scope: RunProjectionScope; workspace: string; executor: AcpRunnerType; threadId: string;
    runId: string; attemptId: string; signal: AbortSignal;
  }): Promise<NativeLoginSession | undefined>;
  close?(): void | Promise<void>;
}

export function hasBoundAcpContext(context: StoreContext | undefined, scope: RunProjectionScope): boolean {
  const auth = context?.auth as AuthContext | undefined;
  if (auth && (auth.type !== 'solid' || auth.viaGatewayApiKey || auth.internalInvocation)) return false;
  const webId = auth?.type === 'solid' ? auth.webId : context?._cachedWebId;
  const podIri = auth?.type === 'solid' ? auth.authorizedPodUrl : context?._cachedPodBaseUrl;
  return webId === scope.webId && typeof podIri === 'string' && normalizeVerifiedPodRoot(podIri) === scope.podIri;
}

type ReplayTaskEvent = (eventName: string, reference: TaskEventReference, context: StoreContext) => Promise<unknown>;

/** Reopens only the authenticated owner/Pod scopes enrolled on this device. */
export class InstalledAcpDevices {
  private readonly logger = getLoggerFor(this);
  private readonly controller = new AbortController();
  private readonly devices = new Map<string, Promise<LocalAcpRunDevice | undefined>>();
  private readonly openedDevices = new Set<LocalAcpRunDevice>();
  private customMaxConcurrentRuns?: number;
  private database?: SqliteDatabase;
  private taskEvents?: LocalTaskEventStore;
  private recovering?: Promise<void>;
  private pairingPoll?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private closing?: Promise<void>;

  constructor(private readonly options: {
    storageRoot: string;
    deviceId: string;
    installation: LocalAcpInstallation;
    resolvePod: PodBaseUrlResolver;
    managedPairings?: boolean;
    ownsRemoteTaskScope?(webId: string, podIri: string): Promise<boolean>;
    pod: Pick<PodChatKitStore,
      'syncNextLocalRunProjection' | 'isProjectedRunCancellationRequested' | 'createRunApprovalSource' |
      'loadTask'> & Partial<Pick<PodChatKitStore, 'loadCommittedTask'>>;
    authorizeScheduledTask(task: Pick<TaskRecordData, 'authBinding'>, context: StoreContext): Promise<boolean>;
    resolveSuperAgentControl?: LocalAcpRunDeviceOptions['resolveSuperAgentControl'];
    openModelAccess?: LocalAcpRunDeviceOptions['openModelAccess'];
    approvalJudge?: LocalAcpRunDeviceOptions['approvalJudge'];
    resolveTaskPolicy?: LocalAcpRunDeviceOptions['resolveTaskPolicy'];
  }) {
    this.customMaxConcurrentRuns = this.readPersistedMaxConcurrentRuns();
  }

  private concurrencyFilePath(): string {
    return path.join(this.options.storageRoot, 'concurrency.json');
  }

  private readPersistedMaxConcurrentRuns(): number | undefined {
    try {
      const parsed = JSON.parse(readFileSync(this.concurrencyFilePath(), 'utf8')) as { maxConcurrentAcpRuns?: unknown };
      return normalizeMaxConcurrentAcpRuns(parsed?.maxConcurrentAcpRuns);
    } catch {
      return undefined;
    }
  }

  private resolveEffectiveLimit(): number {
    return this.customMaxConcurrentRuns ?? resolveDefaultMaxConcurrentAcpRuns();
  }

  public concurrencySnapshot(): AcpConcurrencySnapshot {
    const limit = this.resolveEffectiveLimit();
    const defaultLimit = resolveDefaultMaxConcurrentAcpRuns();
    let running = 0;
    let waitingInput = 0;
    for (const device of this.openedDevices) {
      const counts = device.activeCounts();
      running += counts.running;
      waitingInput += counts.waitingInput;
    }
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

  public setMaxConcurrentRuns(limit: number | null): AcpConcurrencySnapshot {
    if (limit !== null && normalizeMaxConcurrentAcpRuns(limit) === undefined) {
      throw new Error(`maxConcurrentRuns must be an integer between ${MIN_CONCURRENT_ACP_RUNS} and ${MAX_CONCURRENT_ACP_RUNS_LIMIT} or null`);
    }
    const root = this.options.storageRoot;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const file = this.concurrencyFilePath();
    if (limit === null) {
      try {
        unlinkSync(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
      }
      this.customMaxConcurrentRuns = undefined;
    } else {
      const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
      writeFileSync(tmp, JSON.stringify({ maxConcurrentAcpRuns: limit }, null, 2), { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, file);
      this.customMaxConcurrentRuns = limit;
    }
    for (const device of this.openedDevices) {
      device.setMaxConcurrentRuns(limit);
    }
    return this.concurrencySnapshot();
  }

  public async setMaxConcurrentRunsForOwner(limit: number | null, context: StoreContext): Promise<AcpConcurrencySnapshot> {
    const scope = await this.ownerScope(context);
    if (!scope || !await this.resolveContext(scope, this.controller.signal)) {
      throw new Error('Select an authorized execution device');
    }
    return this.setMaxConcurrentRuns(limit);
  }

  public start(replayEvent?: ReplayTaskEvent, reconcilePairings?: (signal: AbortSignal) => Promise<void>): void {
    if (this.controller.signal.aborted || this.timer) return;
    const resume = async () => {
      await this.resume();
      if (replayEvent && !this.controller.signal.aborted) await this.replayTaskEvents(replayEvent);
    };
    const recover = () => {
      if (reconcilePairings) {
        this.pairingPoll ??= reconcilePairings(this.controller.signal).catch(() => {
          if (!this.controller.signal.aborted) this.logger.debug('Device pairing requests are awaiting Cloud access');
        }).finally(() => { this.pairingPoll = undefined; });
      }
      this.recovering ??= resume().catch(() => {
        if (!this.controller.signal.aborted) this.logger.warn('Native ACP scopes are awaiting recovery');
      }).finally(() => { this.recovering = undefined; });
    };
    this.timer = setInterval(recover, 15_000);
    this.timer.unref?.();
    recover();
  }

  public async resolve(scope: RunProjectionScope, executor: AcpRunnerType) {
    const opened = await this.openScope(scope, executor);
    return opened && { accept: opened.acceptAuthorized.bind(opened) };
  }

  public async checkContinuation(...args: Parameters<LocalAcpRunDevice['checkContinuation']>): Promise<void> {
    const opened = await this.openScope(args[1]);
    if (!opened) throw new Error('Original device scope is unavailable');
    await opened.checkContinuation(...args);
  }

  public async readSessionHistory(runId: string, owner: Pick<RunProjectionScope, 'webId' | 'podIri'>,
    requestSignal: AbortSignal): Promise<AcpSessionHistoryReadResult> {
    const { installation } = this.options;
    if (!installation.readSessionHistory) return { status: 'unsupported', items: [], reason: 'this installation does not read conversation history' };
    const signal = AbortSignal.any([requestSignal, this.controller.signal]);
    const scope = { ...owner, deviceId: this.options.deviceId };
    // Startup restores existing writers. A history GET must never enroll a scope,
    // recover a queue, or trigger execution just to look up a conversation.
    if (!await this.resolveContext(scope, signal)) return { status: 'unavailable', items: [], reason: 'the owner login does not open this device scope' };
    // A scope that startup has not restored yet reads as temporarily unavailable, not as a missing conversation.
    const device = await this.devices.get(runExecutionScopeKey(scope));
    if (!device) return { status: 'unavailable', items: [], reason: 'the device has not restored this scope yet' };
    const binding = device.findNativeHistoryBinding(runId, scope);
    if (!binding) return { status: 'missing', items: [], reason: 'this device has no conversation recorded for the run' };
    const input = { ...binding, signal };
    const verify = installation.verifyExecution;
    if (!verify || !await verify(input)) return { status: 'unavailable', items: [], reason: 'the approved workspace is not verified on this device' };
    signal.throwIfAborted();
    const { status, items, reason } = await installation.readSessionHistory(input);
    if (!await verify(input) || !await this.resolveContext(scope, signal)) {
      return { status: 'unavailable', items: [], reason: 'the device scope changed during the read' };
    }
    signal.throwIfAborted();
    // The accepted Run owns this reason independently of native history replay.
    const failureReason = device.failureReasonFor(runId, scope);
    return { status, items, reason, ...(failureReason && { failureReason }) };
  }

  /**
   * The private detail of one open approval request of an accepted Run on this
   * device. Like a history read, it never enrolls a scope or starts anything,
   * and the owner's device scope is revalidated first.
   */
  public async readApprovalDetail(runId: string, approvalId: string, owner: Pick<RunProjectionScope, 'webId' | 'podIri'>,
    requestSignal: AbortSignal): Promise<ApprovalDetail | undefined> {
    const signal = AbortSignal.any([requestSignal, this.controller.signal]);
    const scope = { ...owner, deviceId: this.options.deviceId };
    if (!await this.resolveContext(scope, signal)) return undefined;
    signal.throwIfAborted();
    const device = await this.devices.get(runExecutionScopeKey(scope));
    return device?.readApprovalDetail(runId, approvalId, scope);
  }

  public async findReceipt(scope: RunProjectionScope, requestId: string): Promise<ScheduledLocalRunReceipt | undefined> {
    return (await this.openScope(scope))?.scheduledReceiptForScope(requestId, scope);
  }

  /** Same occurrence lookup with the receiver-facing argument order. */
  public async findScheduledReceipt(requestId: string, scope: RunProjectionScope): Promise<ScheduledLocalRunReceipt | undefined> {
    return this.findReceipt(scope, requestId);
  }

  /**
   * Read a scheduled Task through the installation's own verified context.
   *
   * Dispatch always reads through the enrolment this device already proved, and
   * the managed Cloud Pod only answers the device-bound store. The caller's
   * browser credential is never used as the execution authority.
   */
  public async loadScheduledTask(taskId: string, scope: RunProjectionScope): Promise<TaskRecordData> {
    const context = await this.resolveContext(scope, this.controller.signal);
    if (!context) throw new Error('Scheduled execution scope is unavailable');
    return this.options.pod.loadCommittedTask
      ? this.options.pod.loadCommittedTask(taskId, context) : this.options.pod.loadTask(taskId, context);
  }

  public async stageTaskEvent(event: LocalTaskEventInput, context: StoreContext) {
    const scope = await this.requireEventScope(context);
    const store = this.events();
    const reference = store.stage(scope, event);
    return { reference, confirmed: store.find(scope, event.eventName, reference).confirmed };
  }

  public async readStagedEvent(eventName: string, reference: TaskEventReference, context: StoreContext) {
    return this.events().find(await this.requireEventScope(context), eventName, reference);
  }

  public loadEventPayload(reference: EventLocalRunReference, scope: RunProjectionScope): Record<string, unknown> {
    if (scope.deviceId !== this.options.deviceId) throw new Error('Invalid local task event target');
    return this.events().readPayload(scope, reference);
  }

  public async taskExecutors(context: StoreContext): Promise<DeviceTaskExecutors | undefined> {
    const scope = await this.ownerScope(context);
    if (!scope) return undefined;
    const execution = await this.executorsForScope(scope, this.controller.signal);
    if (execution?.acceptsTaskAssignments && await this.options.ownsRemoteTaskScope?.(scope.webId, scope.podIri)) {
      return { ...execution, acceptsManagedSchedules: true };
    }
    return execution;
  }

  public async approvesRemotePairing(scope: RunProjectionScope, signal: AbortSignal): Promise<boolean> {
    if (scope.deviceId !== this.options.deviceId || this.controller.signal.aborted) return false;
    const verify = this.options.installation.verifyExecution;
    if (!verify || signal.aborted) return false;
    // The configured Cloud has already checked this exact pending scope. The
    // device must independently approve a workspace before confirming it.
    if (!this.options.managedPairings) {
      const verified = await this.options.resolvePod(scope.webId, scope.podIri);
      if (!verified || normalizeVerifiedPodRoot(verified) !== scope.podIri || !await this.resolveContext(scope, signal)) {
        return false;
      }
    }
    const executors = await this.executorCatalog(scope, signal);
    for (const { workspace, runner } of executors?.workspaces ?? []) {
      const reference = parseRunnerReference(runner);
      if (reference?.protocol === 'acp' && reference.type !== 'pi' &&
          await verify({ scope, workspace, executor: reference.type, signal }) && !signal.aborted) return true;
    }
    return false;
  }

  private async executorsForScope(scope: RunProjectionScope, signal: AbortSignal): Promise<DeviceTaskExecutors | undefined> {
    if (!await this.resolveContext(scope, signal)) return undefined;
    return this.executorCatalog(scope, signal);
  }

  private async executorCatalog(scope: RunProjectionScope, signal: AbortSignal): Promise<DeviceTaskExecutors | undefined> {
    const { registry } = this.options.installation;
    if (!registry.taskExecutorStatuses) return undefined;
    const enabled = await this.options.installation.enabledExecutors?.(scope, signal);
    const executors = registry.taskExecutorStatuses().filter(entry =>
      !enabled || enabled.some(executor => entry.runner === `acp:${executor}`));
    const workspaces = await this.options.installation.taskWorkspaces?.(scope, signal);
    return { deviceId: scope.deviceId, executors,
      concurrency: this.concurrencySnapshot(),
      ...(workspaces && { workspaces: workspaces.filter(({ runner }) => executors.some(executor =>
        executor.runner === runner && executor.probed && executor.availability === 'unverified')) }),
      ...(this.options.installation.authorizeTaskWorkspace && { acceptsTaskAssignments: true as const }) };
  }

  public bindTaskExecution: NonNullable<TaskServiceOptions['bindExecutionDevice']> = async (task, context) => {
    const { installation, deviceId } = this.options;
    const runner = parseRunnerReference(task.runner);
    if (task.deviceId !== deviceId || runner?.protocol !== 'acp' || runner.type === 'pi' || !installation.registry.hasProbedRuntime(runner.type) ||
        !installation.authorizeTaskWorkspace || task.authBinding?.status !== 'active') return false;
    const scope = await this.ownerScope(context);
    const signal = this.controller.signal;
    if (!scope || task.authBinding.webId !== scope.webId ||
        !await installation.authorizeTaskWorkspace({ scope, workspace: task.workspace, executor: runner.type, signal }) ||
        !await this.options.authorizeScheduledTask(task, context) || !await this.openScope(scope, runner.type) || signal.aborted) {
      return false;
    }
    // A replayed creation verified the same Task again. Both executors keep its latest verified grant.
    this.db().prepare(`
      INSERT INTO acp_task_assignments (scope, task, runner, workspace, grant_id) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (scope, task) DO UPDATE SET runner = excluded.runner, workspace = excluded.workspace, grant_id = excluded.grant_id
    `)
      .run(runExecutionScopeKey(scope), resolveTaskResource(scope.podIri, task.id), task.runner, task.workspace, task.authBinding.id);
    return true;
  };

  public async managedTaskContext(context: StoreContext, deviceId: string): Promise<StoreContext | undefined> {
    if (deviceId !== this.options.deviceId) return undefined;
    const scope = await this.ownerScope(context).catch(() => undefined);
    return scope && this.managedTaskContextFor(scope);
  }

  public async managedTaskContextFor(scope: RunProjectionScope): Promise<StoreContext | undefined> {
    const { deviceId, ownsRemoteTaskScope } = this.options;
    if (scope.deviceId !== deviceId || this.controller.signal.aborted ||
        !await ownsRemoteTaskScope?.(scope.webId, scope.podIri)) return undefined;
    return this.resolveContext(scope, this.controller.signal);
  }

  public async managedTaskAgent(context: StoreContext, deviceId: string): Promise<{
    context: StoreContext; binding: TaskAgentBinding;
  } | undefined> {
    const local = await this.managedTaskContext(context, deviceId);
    const auth = local?.auth as AuthContext | undefined;
    const lease = local?.taskCredential as { credentialRef?: string } | undefined;
    if (!local || auth?.type !== 'solid' || !auth.clientId || !lease?.credentialRef) return undefined;
    return { context: local, binding: { assignedTo: DEFAULT_TASK_AGENT.iri, authBinding: {
      id: lease.credentialRef, kind: 'solid-client-credentials', webId: auth.webId,
      clientId: auth.clientId, status: 'active', createdAt: Math.floor(Date.now() / 1000),
    } } };
  }

  public async *managedScheduleContexts(): AsyncGenerator<StoreContext> {
    const assignments = this.db().prepare<{ id: string; scope: string }>(`
      SELECT s.id, s.scope FROM acp_device_scopes AS s
      WHERE EXISTS (SELECT 1 FROM acp_task_assignments AS a WHERE a.scope = s.id)
      ORDER BY s.id
    `).all();
    for (const row of assignments) {
      if (this.controller.signal.aborted) return;
      try {
        const scope = JSON.parse(row.scope) as RunProjectionScope;
        if (runExecutionScopeKey(scope) !== row.id) continue;
        const context = await this.managedTaskContextFor(scope);
        if (context) yield context;
      } catch {
        if (!this.controller.signal.aborted) this.logger.warn('A managed task scope is awaiting authorized access');
      }
    }
  }

  public acceptsManagedTask(task: TaskRecordData, context: StoreContext): boolean {
    const auth = context.auth as AuthContext | undefined;
    const lease = context.taskCredential as { credentialRef?: string } | undefined;
    if (auth?.type !== 'solid' || !auth.authorizedPodUrl || !lease?.credentialRef ||
        task.authBinding?.id !== lease.credentialRef) return false;
    return this.hasTaskAssignment(task, { webId: auth.webId, podIri: auth.authorizedPodUrl, deviceId: this.options.deviceId });
  }

  public managedTaskIds(context: StoreContext): string[] {
    const auth = context.auth as AuthContext | undefined;
    const lease = context.taskCredential as { credentialRef?: string } | undefined;
    if (auth?.type !== 'solid' || !auth.authorizedPodUrl || !lease?.credentialRef) return [];
    const scope = runExecutionScopeKey({ webId: auth.webId, podIri: auth.authorizedPodUrl, deviceId: this.options.deviceId });
    return this.db().prepare<{ task: string }>('SELECT task FROM acp_task_assignments WHERE scope = ? AND grant_id = ? ORDER BY task')
      .all(scope, lease.credentialRef).map(row => row.task);
  }

  /** A trigger stays on the assigned device or the device that accepted a legacy task. */
  public async resolveScheduledDevice(task: TaskRecordData, context: StoreContext):
    Promise<{ deviceId: string; deliver: ScheduledLocalRunTransport } | undefined> {
    if (task.authBinding?.status !== 'active') return undefined;
    const scope = await this.ownerScope(context);
    if (!scope || task.authBinding.webId !== scope.webId) return undefined;
    const { pod, deviceId } = this.options;
    const boundTaskId = task.id;
    const device = await this.openScope(scope);
    if (!device || !this.taskBelongsToDevice(task, scope, device)) return undefined;
    return {
      deviceId,
      deliver: async (reference, signal) => {
        if (reference.taskId !== boundTaskId) throw new Error('Scheduled Run belongs to another bound task');
        const live = signal ? AbortSignal.any([signal, this.controller.signal]) : this.controller.signal;
        live.throwIfAborted();
        return acceptScheduledLocalRun({
          reference, scope, requireOccurrenceClaim: true,
          receipt: async (requestId, authority) => device.scheduledReceiptForScope(requestId, authority),
          loadEventPayload: async event => this.loadEventPayload(event, scope),
          accept: async (request, authority) => {
            live.throwIfAborted();
            return device.acceptAuthorized(request, authority);
          },
          loadTask: async taskId => {
            const authorized = await this.resolveContext(scope, live);
            if (!authorized) throw new Error('Scheduled execution scope lost access to its Pod');
            const latest = pod.loadCommittedTask
              ? await pod.loadCommittedTask(taskId, authorized) : await pod.loadTask(taskId, authorized);
            if (!this.taskBelongsToDevice(latest, scope, device) ||
                latest.authBinding?.webId !== scope.webId || latest.authBinding.status !== 'active' ||
                !await this.options.authorizeScheduledTask(latest, authorized)) {
              throw new Error('Scheduled task credential is unavailable');
            }
            return latest;
          },
        });
      },
    };
  }

  private taskBelongsToDevice(task: TaskRecordData, scope: RunProjectionScope, device: LocalAcpRunDevice): boolean {
    return taskExecutionDevice(task) === undefined
      ? device.hasAcceptedTask(resolveTaskResource(scope.podIri, task.id), scope)
      : this.hasTaskAssignment(task, scope);
  }

  public async verifyTaskAssignment(task: TaskRecordData, scope: RunProjectionScope, context: StoreContext): Promise<boolean> {
    return this.hasTaskAssignment(task, scope) && await this.options.authorizeScheduledTask(task, context);
  }

  private hasTaskAssignment(task: TaskRecordData, scope: RunProjectionScope): boolean {
    if (scope.deviceId !== this.options.deviceId || taskExecutionDevice(task) !== scope.deviceId ||
        task.authBinding?.webId !== scope.webId || task.authBinding.status !== 'active') return false;
    return Boolean(this.db().prepare(`
      SELECT 1 FROM acp_task_assignments WHERE scope = ? AND task = ? AND runner = ? AND workspace = ? AND grant_id = ?
    `).get(runExecutionScopeKey(scope), resolveTaskResource(scope.podIri, task.id), task.runner, task.workspace, task.authBinding.id));
  }

  private async ownerScope(context: StoreContext): Promise<RunProjectionScope | undefined> {
    const auth = context.auth as AuthContext | undefined;
    if (this.controller.signal.aborted || auth?.type !== 'solid' || auth.viaGatewayApiKey || auth.internalInvocation) return undefined;
    // Discover the approved receiver from the same owner/Pod binding used by
    // dispatch. Opening a remote RDF store would couple admission to sync.
    const podIri = await resolveOwnerPodBaseUrl(auth.webId, this.options.resolvePod, auth);
    return { webId: auth.webId, podIri, deviceId: this.options.deviceId };
  }

  private async requireEventScope(context: StoreContext): Promise<RunProjectionScope> {
    const scope = await this.ownerScope(context);
    if (!scope || !await this.resolveContext(scope, this.controller.signal)) {
      throw new Error('Device task event requires an approved execution scope');
    }
    return scope;
  }

  private events(): LocalTaskEventStore {
    return this.taskEvents ??= new LocalTaskEventStore(this.db());
  }

  private async openScope(scope: RunProjectionScope, executor?: AcpRunnerType): Promise<LocalAcpRunDevice | undefined> {
    const signal = this.controller.signal;
    if (signal.aborted || scope.deviceId !== this.options.deviceId) return undefined;
    const binding = { webId: scope.webId, podIri: normalizeVerifiedPodRoot(scope.podIri), deviceId: scope.deviceId };
    const key = runExecutionScopeKey(binding);
    const enrolled = this.db().prepare('SELECT id FROM acp_device_scopes WHERE id = ?').get(key);
    if (!enrolled && (!executor || !this.options.installation.registry.hasProbedRuntime(executor))) return undefined;
    if (!enrolled && executor && this.options.installation.enabledExecutors &&
        !(await this.options.installation.enabledExecutors(binding, signal)).includes(executor)) return undefined;
    if (!await this.resolveContext(binding, signal) || signal.aborted) {
      if (!executor) throw new Error('Cannot verify an enrolled ACP receipt');
      return undefined;
    }
    if (!enrolled) {
      this.db().prepare('INSERT INTO acp_device_scopes (id, scope) VALUES (?, ?) ON CONFLICT DO NOTHING')
        .run(key, JSON.stringify(binding));
    }
    const device = await this.open(key, binding);
    if (!device && !executor) throw new Error('Cannot read an enrolled ACP receipt');
    return device;
  }

  public close(): Promise<void> {
    return this.closing ??= this.shutdown();
  }

  private async shutdown(): Promise<void> {
    this.controller.abort();
    clearInterval(this.timer);
    await Promise.allSettled([this.recovering, this.pairingPoll]);
    const devices = await Promise.allSettled(this.devices.values());
    await Promise.allSettled(devices.flatMap(entry => entry.status === 'fulfilled' && entry.value ? [entry.value.close()] : []));
    this.openedDevices.clear();
    try { this.database?.close(); } finally { await this.options.installation.close?.(); }
  }

  private async resume(): Promise<void> {
    const signal = this.controller.signal;
    const rows = this.db().prepare<{ id: string; scope: string }>('SELECT id, scope FROM acp_device_scopes ORDER BY id').all();
    for (const row of rows) {
      if (signal.aborted) return;
      if (this.devices.has(row.id)) continue;
      try {
        const scope = JSON.parse(row.scope) as RunProjectionScope;
        if (scope.deviceId !== this.options.deviceId || runExecutionScopeKey(scope) !== row.id) continue;
        if (await this.resolveContext(scope, signal) && !signal.aborted) await this.open(row.id, scope);
      } catch {
        if (!signal.aborted) this.logger.warn('One native ACP scope is awaiting authorized access');
      }
    }
  }

  private async replayTaskEvents(replay: ReplayTaskEvent): Promise<void> {
    const signal = this.controller.signal;
    for (const { scope, eventName, reference } of this.events().pending()) {
      if (signal.aborted) return;
      if (scope.deviceId !== this.options.deviceId) continue;
      try {
        const context = await this.resolveContext(scope, signal);
        if (context && !signal.aborted) await replay(eventName, reference, context);
      } catch {
        if (!signal.aborted) this.logger.warn('A staged device event is awaiting delivery');
      }
    }
  }

  private async resolveContext(scope: RunProjectionScope, signal: AbortSignal): Promise<StoreContext | undefined> {
    signal.throwIfAborted();
    const context = await this.options.installation.resolveContext(scope, signal);
    signal.throwIfAborted();
    if (!context || !hasBoundAcpContext(context, scope)) return undefined;
    if (!context.auth) return context;
    // The installation can reuse the authenticated session. A worker still
    // needs its own Pod reads, since assignments and grants can change between turns.
    const fresh = { ...context };
    for (const key of Object.keys(fresh)) {
      if (key.startsWith('_cached') || key.startsWith('_thread')) delete fresh[key];
    }
    return fresh;
  }

  private open(key: string, scope: RunProjectionScope): Promise<LocalAcpRunDevice | undefined> {
    if (this.controller.signal.aborted) return Promise.resolve(undefined);
    const existing = this.devices.get(key);
    if (existing) return existing;
    const { installation, pod } = this.options;
    const device = LocalAcpRunDevice.open({
      storageDir: nativeAcpScopeStorageDirectory(this.options.storageRoot, scope), scope, registry: installation.registry,
      resolveContext: signal => this.resolveContext(scope, signal),
      verifyExecution: installation.verifyExecution && ((workspace, executor, signal) =>
        installation.verifyExecution!({ scope, workspace, executor, signal })),
      hasNativeSession: installation.hasNativeSession && (input => installation.hasNativeSession!({ scope, ...input })),
      loginAccount: installation.loginAccount && (input => installation.loginAccount!({ scope, ...input })),
      openLogin: installation.openLogin && (input => installation.openLogin!({ scope, ...input })),
      syncNextProjection: async (outbox, dispatch, signal) => {
        const context = await this.resolveContext(scope, signal);
        if (!context) return false;
        return pod.syncNextLocalRunProjection(outbox, dispatch, scope, context);
      },
      resolveApprovals: async ({ runId, attemptId }, signal) => {
        const context = await this.resolveContext(scope, signal);
        return context ? pod.createRunApprovalSource({ runId, scope: { ...scope, attemptId }, executor: 'acp' }, context) : undefined;
      },
      resolveCancellation: async ({ runId, attemptId }, signal) => {
        const context = await this.resolveContext(scope, signal);
        return context ? pod.isProjectedRunCancellationRequested(runId, { ...scope, attemptId }, context, signal) : false;
      },
      ...(this.options.resolveSuperAgentControl ? { resolveSuperAgentControl: this.options.resolveSuperAgentControl } : {}),
      ...(this.options.openModelAccess ? { openModelAccess: this.options.openModelAccess } : {}),
      ...(this.options.approvalJudge ? { approvalJudge: this.options.approvalJudge } : {}),
      ...(this.options.resolveTaskPolicy ? { resolveTaskPolicy: this.options.resolveTaskPolicy } : {}),
      resolveMaxConcurrentRuns: () => this.resolveEffectiveLimit(),
    }).then(opened => {
      if (!this.controller.signal.aborted) this.openedDevices.add(opened);
      return opened;
    }).catch(error => {
      this.devices.delete(key);
      if (error instanceof LocalStorageLockBusyError) return undefined;
      throw error;
    });
    this.devices.set(key, device);
    return device;
  }

  private db(): SqliteDatabase {
    if (this.database) return this.database;
    const root = this.options.storageRoot;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const directory = lstatSync(root);
    if (!directory.isDirectory() || (directory.mode & 0o077) !== 0) throw new Error('Native ACP registry requires private device storage');
    const db = getSqliteRuntime().openDatabase(path.join(root, 'scopes.sqlite'));
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS acp_device_scopes (id TEXT PRIMARY KEY, scope TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS acp_task_assignments (
          scope TEXT NOT NULL, task TEXT NOT NULL, runner TEXT NOT NULL, workspace TEXT NOT NULL, grant_id TEXT NOT NULL,
          PRIMARY KEY (scope, task)
        );
      `);
      this.database = db;
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }
}
