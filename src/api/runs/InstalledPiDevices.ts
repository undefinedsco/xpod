import { getLoggerFor } from 'global-logger-factory';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getSqliteRuntime, type SqliteDatabase } from '../../storage/SqliteRuntime';
import type { PodAccessFetchProvider, TaskCredentialSource } from '../ai-gateway/pod/OwnerPodAccess';
import type { PodBaseUrlResolver } from '../ai-gateway/pod/PodBaseUrlResolver';
import { normalizeVerifiedPodRoot, resolveOwnerPodBaseUrl } from '../ai-gateway/pod/PodBaseUrlResolver';
import type { AuthContext } from '../auth/AuthContext';
import type { PodChatKitStore } from '../chatkit/pod-store';
import type { StoreContext } from '../chatkit/store';
import type { TaskAgentBinding } from '../tasks/TaskAgentBinding';
import { DEFAULT_TASK_AGENT } from '../tasks/TaskAgentBinding';
import type { TaskServiceOptions } from '../tasks/TaskService';
import {
  LocalTaskEventStore, type LocalTaskEventInput, type StagedTaskEvent, type TaskEventReference,
} from '../tasks/LocalTaskEventStore';
import { resolveTaskResource, taskExecutionDevice, type TaskRecordData } from '../tasks/store';
import { parseRunnerReference, type DeviceTaskExecutors } from './AgentRuntimeTypes';
import { createLocalPiDeviceAccess } from './LocalPiDeviceAccess';
import { requireLocalPiContinuation, type PendingLocalRunDispatch } from './LocalRunDispatchStore';
import {
  acceptScheduledLocalRun, type EventLocalRunReference, type ScheduledLocalRunReceipt,
} from './ScheduledLocalRun';
import type { ScheduledLocalRunTransport } from './LocalRunDelivery';
import { InstalledPiDurableModule } from './InstalledPiDurableModule';
import { openLocalPiDevice } from './openLocalPiDevice';
import { runExecutionScopeKey, type RunProjectionScope } from './RunProjectionOutbox';

interface DeviceBinding {
  scope: RunProjectionScope;
  grant: { credentialRef: string; version: number };
  modelId: string;
}

type OpenedDevice = Awaited<ReturnType<typeof openLocalPiDevice>>;

/** Scheduler delivery of a staged event by reference under the device's grant. */
export type ReplayTaskEvent = (eventName: string, reference: TaskEventReference, context: StoreContext) => Promise<unknown>;

/**
 * `admission` resolves fresh current ownership for new work; `recovery` may use
 * the persisted binding for work this installation already committed.
 */
type AccessMode = 'admission' | 'recovery';

/**
 * What this writer admission may do to the optional Pi module.
 *
 * `load` is every ordinary lookup and is strictly offline: status, catalogue,
 * history, receipt, continuation, recovery and follow-up turns never install.
 * `first-use` is the ONE narrow opt-in for an already authorized, verified
 * new-work scope; it is not a provider id, a scheduling mode or a broad mode.
 */
type WriterAdmission = 'load' | 'first-use';

/** Only a verified absent optional module is upgradeable; every other cause is final. */
function isModuleAbsence(error: unknown): boolean {
  return (error as { code?: unknown } | undefined)?.code === 'module_not_staged';
}

/**
 * The ONE writer admission for one enrolled scope.
 *
 * `request` is the device actually being opened. `upgrade` is the single
 * first-use retry claimed after that request ended in genuine module absence, so
 * an authorized waiter and any other concurrent caller share one installer run
 * and one device instead of racing or overwriting each other.
 *
 * `provisional` records that `binding` came from a fresh enrollment that is not
 * durable yet: the scope is written only once this writer proved the optional
 * module can start, so a failed install can never leave an enrolled scope whose
 * receipt lookup fails closed forever.
 */
interface DeviceAdmission {
  readonly binding: DeviceBinding;
  readonly request: Promise<OpenedDevice>;
  /** True when `request` itself was allowed to install. */
  readonly firstUse: boolean;
  /** True when `binding` is a fresh enrollment still waiting for its writer. */
  readonly provisional: boolean;
  upgrade?: Promise<OpenedDevice>;
}

/** A resolved enrollment: either the durable row or one still awaiting its writer. */
interface PendingEnrollment {
  binding: DeviceBinding;
  provisional: boolean;
}

/** Owns the durable set of user-selected Pi scopes on this installation. */
export class InstalledPiDevices {
  private readonly logger = getLoggerFor(this);
  private readonly opening = new Map<string, DeviceAdmission>();
  private readonly enrolling = new Map<string, Promise<PendingEnrollment | undefined>>();
  private readonly runtime = new InstalledPiDurableModule();
  private readonly controller = new AbortController();
  private database?: SqliteDatabase;
  private taskEvents?: LocalTaskEventStore;
  private timer?: ReturnType<typeof setInterval>;
  private pairingPoll?: Promise<void>;
  private recovery?: Promise<void>;
  private closing?: Promise<void>;

  constructor(private readonly options: {
    storageRoot: string;
    deviceId: string;
    pod: PodChatKitStore;
    /**
     * Fresh current ownership for new work: enrollment, catalogue, preflight and
     * delivery admission. A managed installation answers this only from a current
     * confirmed pairing snapshot, never from remembered state.
     */
    resolvePod: PodBaseUrlResolver;
    /**
     * Persisted ownership for work this installation already committed.
     *
     * Opening an enrolled scope, its continuation history and its durable recovery
     * use the exact binding a previous confirmed snapshot recorded, so a Cloud
     * outage never expires an accepted attempt. It still admits no new Run:
     * delivery, catalogue and preflight resolve through `resolvePod` first, and
     * removal of the binding closes this path too.
     */
    recoveryPod?: PodBaseUrlResolver;
    /**
     * The Cloud pairing record already proved this exact owner/Pod/device; the
     * installation still approves only a scope it enrolled itself.
     */
    managedPairings?: boolean;
    /** Distinguishes remote Cloud-paired Pods from this Local installation's own Pod. */
    ownsRemoteTaskScope?: (webId: string, podIri: string) => Promise<boolean>;
    /** Origin of this Local installation's own Pod server (`solidBaseUrl ?? publicUrl`). */
    localPodOrigin?: string;
    /** The host's owner-bound transport for installed workspace reads. */
    podAccess?: PodAccessFetchProvider;
    grants: Pick<TaskCredentialSource, 'activeFor' | 'forRef'>;
    invocationKeys: Parameters<typeof createLocalPiDeviceAccess>[0]['invocationKeys'];
    gateway: { canonicalBaseUrl: string; runtimeBaseUrl: string; fetch?: typeof fetch };
  }) {}

  public start(
    reconcilePairings?: (signal: AbortSignal) => Promise<void>,
    replayTaskEvent?: ReplayTaskEvent,
  ): void {
    if (this.controller.signal.aborted || this.timer) return;
    const resume = () => {
      // A timer callback may already be queued when shutdown clears the interval.
      // An aborted installation starts no new poll and no new recovery pass.
      if (this.controller.signal.aborted) return;
      if (reconcilePairings) {
        this.pairingPoll ??= reconcilePairings(this.controller.signal).catch(() => {
          if (!this.controller.signal.aborted) this.logger.debug('Pi pairing requests are awaiting Cloud access');
        }).finally(() => { this.pairingPoll = undefined; });
      }
      this.recovery ??= Promise.resolve().then(async () => {
        await this.resume();
        // Replay shares this exact single-flight pass, so a timer tick can never
        // start a concurrent replay and shutdown already awaits the callback.
        if (replayTaskEvent && !this.controller.signal.aborted) await this.replayTaskEvents(replayTaskEvent);
      }).catch(() => {
        if (!this.controller.signal.aborted) this.logger.warn('Local Pi devices are awaiting recovery');
      }).finally(() => { this.recovery = undefined; });
    };
    this.timer = setInterval(resume, 15_000);
    this.timer.unref?.();
    resume();
  }

  public knowsOwner(webId: string): boolean {
    if (this.controller.signal.aborted) return false;
    return this.db().prepare(`
      SELECT 1 FROM pi_devices WHERE json_extract(binding, '$.scope.webId') = ? LIMIT 1
    `).get(webId) !== undefined;
  }

  /** Discover a locally authorized scope without opening Pod data or enrolling it. */
  public async hasTaskWorkspace(scope: RunProjectionScope): Promise<boolean> {
    const signal = this.controller.signal;
    if (signal.aborted || scope.deviceId !== this.options.deviceId) return false;
    const binding = this.read(runExecutionScopeKey(scope));
    const grant = binding?.grant ?? await this.activeGrant(scope.webId, signal);
    // The catalogue advertises new work, so it needs the same fresh ownership
    // and exact grant any new delivery would need.
    return Boolean(grant && await this.access({ scope, grant }).resolvePodContext(signal));
  }

  /**
   * Enrollment is called only after the API authorized an explicit device selection.
   *
   * `firstUse` is the narrow opt-in reserved for the already verified new-work
   * callers (independently authenticated delivery and an assigned scheduled
   * occurrence). Every other caller keeps the strict, offline load.
   */
  public async resolve(
    scope: RunProjectionScope,
    enroll = false,
    firstUse = false,
  ): Promise<OpenedDevice> {
    return (await this.openScope(scope, enroll, 'admission', firstUse ? 'first-use' : 'load'))?.opened;
  }

  /**
   * Open an already enrolled scope for work this installation already committed.
   *
   * Only durable recovery uses this: an accepted Run, its native continuation
   * history or its tool decisions must stay reachable while their own recorded
   * enrollment and exact grant remain valid, even if Cloud is unreachable. It
   * never admits a new Run because delivery, preflight, catalogue and chat start
   * all resolve through the fresh `resolvePod` instead.
   */
  public async resolveRecovery(scope: RunProjectionScope): Promise<OpenedDevice> {
    return (await this.openScope(scope, false, 'recovery'))?.opened;
  }

  /**
   * Open an already enrolled scope and its own authorized Pod context, without enrolling.
   *
   * The context is the exact binding's verified owner/Pod/device scope with the task-layer grant
   * it recorded. Callers that must read Pod data on behalf of the interactive owner use this
   * context, never the browser credential that proved the owner to the API.
   */
  public async openEnrolled(scope: RunProjectionScope): Promise<{
    opened: NonNullable<OpenedDevice>;
    context: StoreContext;
  } | undefined> {
    return this.openScope(scope, false, 'recovery');
  }

  private async openScope(
    scope: RunProjectionScope,
    enroll: boolean,
    mode: AccessMode = 'admission',
    admission: WriterAdmission = 'load',
  ): Promise<{
    opened: NonNullable<OpenedDevice>;
    context: StoreContext;
  } | undefined> {
    if (this.controller.signal.aborted || scope.deviceId !== this.options.deviceId) return undefined;
    const key = runExecutionScopeKey(scope);
    let pending: PendingEnrollment | undefined;
    if (enroll) {
      pending = await this.enroll(scope, key);
    } else {
      const binding = this.read(key);
      pending = binding && { binding, provisional: false };
    }
    if (!pending) return undefined;
    const context = await this.access(pending.binding, mode).resolvePodContext(this.controller.signal);
    if (!context) return undefined;
    const opened = await this.open(key, pending, admission);
    if (!opened) return undefined;
    // Shutdown may have completed while this admission settled. The device it
    // owns is already drained by `shutdown`, so a late caller receives nothing
    // instead of a writer whose installation authority has closed.
    if (this.controller.signal.aborted) return undefined;
    return { opened, context };
  }

  /**
   * One Task assigned by the API to this installation's Pi runner.
   *
   * The API has already selected this exact device; the installation still
   * requires a fresh admission of the owner/Pod/device scope, an active local
   * grant for that exact owner and the Pod-root workspace it can actually run.
   * Only then is the assignment durable, so neither a forged Task row nor a
   * selection borrowed from the ACP installation can schedule Pi work.
   */
  private async verifiedNewTaskScope(
    task: Parameters<NonNullable<TaskServiceOptions['bindExecutionDevice']>>[0], context: StoreContext,
  ): Promise<RunProjectionScope | undefined> {
    if (task.deviceId !== this.options.deviceId || task.runner !== 'pi:pi') return undefined;
    if (!task.authBinding || task.authBinding.status !== 'active') return undefined;
    const scope = await this.ownerScope(context).catch(() => undefined);
    if (!scope || task.authBinding.webId !== scope.webId) return undefined;
    const isRemote = this.isRemoteManagedPod(scope)
      || (this.options.ownsRemoteTaskScope
        ? await this.options.ownsRemoteTaskScope(scope.webId, scope.podIri)
        : false);
    if (!(isPodRootWorkspace(task.workspace, scope.podIri) || isAllowedLocalFileWorkspace(task.workspace, isRemote))) return undefined;
    const signal = this.controller.signal;
    if (signal.aborted) return undefined;
    const grant = await this.options.grants.forRef({ ownerWebId: scope.webId, credentialRef: task.authBinding.id });
    signal.throwIfAborted();
    if (!grant) return undefined;
    if (!await this.access({ scope, grant }, 'admission').resolvePodContext(signal)) return undefined;
    return scope;
  }

  public verifyTaskExecutionBinding: NonNullable<TaskServiceOptions['bindExecutionDevice']> = async (task, context) =>
    Boolean(await this.verifiedNewTaskScope(task, context));

  public bindTaskExecution: NonNullable<TaskServiceOptions['bindExecutionDevice']> = async (task, context) => {
    const scope = await this.verifiedNewTaskScope(task, context);
    if (!scope || !task.authBinding) return false;
    this.db().prepare(`
      INSERT INTO pi_task_assignments (scope, task, runner, workspace, grant_id) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (scope, task) DO UPDATE SET runner = excluded.runner, workspace = excluded.workspace, grant_id = excluded.grant_id
    `).run(runExecutionScopeKey(scope), resolveTaskResource(scope.podIri, task.id), task.runner, task.workspace, task.authBinding.id);
    return true;
  };

  /**
   * The Pi installation's catalogue needs the same fresh admission as a delivery.
   *
   * `executors` stays empty: the installed Pi runtime is one built-in runner,
   * and the API merges this capability with ACP's verified executor list rather
   * than letting one provider overwrite the other.
   */
  public async taskExecutors(context: StoreContext): Promise<DeviceTaskExecutors | undefined> {
    const scope = await this.ownerScope(context).catch(() => undefined);
    if (!scope) return undefined;
    return await this.hasTaskWorkspace(scope)
      ? { deviceId: this.options.deviceId, piWorkspace: scope.podIri, continuesPi: true, acceptsManagedSchedules: true, executors: [] }
      : undefined;
  }

  public async managedTaskContext(context: StoreContext, deviceId: string): Promise<StoreContext | undefined> {
    if (deviceId !== this.options.deviceId) return undefined;
    const scope = await this.ownerScope(context).catch(() => undefined);
    return scope ? this.managedTaskContextFor(scope) : undefined;
  }

  /** A fresh admitted owner/Pod/device scope carrying its own exact task-layer lease. */
  public async managedTaskContextFor(scope: RunProjectionScope): Promise<StoreContext | undefined> {
    if (scope.deviceId !== this.options.deviceId || this.controller.signal.aborted) return undefined;
    return this.resolveManagedContext(scope, this.controller.signal);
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

  /** Only scopes holding at least one Pi assignment are scheduled; legacy Tasks stay legacy. */
  public async *managedScheduleContexts(): AsyncGenerator<StoreContext> {
    const rows = this.db().prepare<{ scope: string }>(
      'SELECT DISTINCT scope FROM pi_task_assignments ORDER BY scope',
    ).all();
    for (const row of rows) {
      if (this.controller.signal.aborted) return;
      try {
        // A persisted scope is its canonical key triple, never a caller's shape:
        // re-deriving the key proves the row still names one verified scope.
        const scope = parseExecutionScope(row.scope);
        if (!scope || runExecutionScopeKey(scope) !== row.scope) continue;
        const context = await this.resolveManagedContext(scope, this.controller.signal);
        if (context) yield context;
      } catch {
        if (!this.controller.signal.aborted) this.logger.warn('A managed Pi task scope is awaiting authorized access');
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
    return this.db().prepare<{ task: string }>('SELECT task FROM pi_task_assignments WHERE scope = ? AND grant_id = ? ORDER BY task')
      .all(scope, lease.credentialRef).map(row => row.task);
  }

  /** A trigger stays on the Pi device the Task was assigned to; legacy Tasks keep their old path. */
  public async resolveScheduledDevice(task: TaskRecordData, context: StoreContext):
    Promise<{ deviceId: string; deliver: ScheduledLocalRunTransport } | undefined> {
    if (task.authBinding?.status !== 'active') return undefined;
    const scope = await this.ownerScope(context).catch(() => undefined);
    if (!scope || task.authBinding.webId !== scope.webId || !this.hasTaskAssignment(task, scope)) return undefined;
    if (!isPodRootWorkspace(task.workspace, scope.podIri)) return undefined;
    const { deviceId, pod } = this.options;
    const boundTaskId = task.id;
    return {
      deviceId,
      deliver: async (
        reference: Parameters<ScheduledLocalRunTransport>[0],
        signal?: AbortSignal,
      ) => {
        if (reference.taskId !== boundTaskId) throw new Error('Scheduled Run belongs to another bound task');
        const live = signal ? AbortSignal.any([signal, this.controller.signal]) : this.controller.signal;
        live.throwIfAborted();
        return acceptScheduledLocalRun({
          reference, scope, requireOccurrenceClaim: true,
          // Receipt reads stay strictly load-only and never install: a committed
          // enrollment that cannot answer fails closed, and a scope with no
          // committed enrollment truthfully has no prior occurrence.
          receipt: async (requestId, authority) => this.findReceipt(authority, requestId),
          loadEventPayload: async event => this.loadEventPayload(event, scope),
          // Only here, after `acceptScheduledLocalRun` re-read the current due
          // occurrence and its exact assignment, may the optional module install.
          accept: async (request, authority) => {
            live.throwIfAborted();
            const opened = await this.openScope(scope, true, 'admission', 'first-use');
            if (!opened) throw new Error('Scheduled execution device is unavailable');
            live.throwIfAborted();
            return opened.opened.device.accept(request, authority);
          },
          loadTask: async taskId => {
            const authorized = await this.resolveManagedContext(scope, live);
            if (!authorized) throw new Error('Scheduled execution scope lost access to its Pod');
            const latest = await pod.loadCommittedTask(taskId, authorized);
            if (!this.hasTaskAssignment(latest, scope) || latest.authBinding?.webId !== scope.webId ||
                latest.authBinding.status !== 'active') {
              throw new Error('Scheduled task credential is unavailable');
            }
            return latest;
          },
        });
      },
    };
  }

  /**
   * Independent receiver proof for one assigned Pi occurrence.
   *
   * It requires this installation's own durable assignment for the exact
   * owner/Pod/device, runner and workspace, plus the Task's active grant, then
   * re-leases that grant and re-admits the owner/Pod/device scope. The caller's
   * browser credential is never used as the execution authority.
   */
  public async verifyTaskAssignment(task: TaskRecordData, scope: RunProjectionScope): Promise<boolean> {
    if (this.controller.signal.aborted || !this.hasTaskAssignment(task, scope)) return false;
    const signal = this.controller.signal;
    const grant = await this.activeGrant(scope.webId, signal);
    if (!grant || grant.credentialRef !== task.authBinding?.id) return false;
    return Boolean(await this.access({ scope, grant }, 'admission').resolvePodContext(signal));
  }

  /**
   * Read the exact Task definition through this installation's verified scope.
   *
   * The receiver's browser credential only selects the owner/Pod. The device
   * re-leases its own active grant and reads through the managed store when the
   * Pod is a paired Cloud one. A pending occurrence needs no prior enrollment,
   * so its first delivery can still be read and admitted.
   */
  public async loadScheduledTask(taskId: string, scope: RunProjectionScope): Promise<TaskRecordData> {
    if (scope.deviceId !== this.options.deviceId) throw new Error('Scheduled Task belongs to another device');
    const signal = this.controller.signal;
    const context = await this.resolveManagedContext(scope, signal);
    if (!context) throw new Error('Scheduled execution scope is unavailable');
    signal.throwIfAborted();
    return this.options.pod.loadCommittedTask(taskId, context);
  }

  public async stageTaskEvent(event: LocalTaskEventInput, context: StoreContext): Promise<{
    reference: TaskEventReference; confirmed: boolean;
  }> {
    const scope = await this.requireEventScope(context);
    const store = this.events();
    const reference = store.stage(scope, event);
    return { reference, confirmed: store.find(scope, event.eventName, reference).confirmed };
  }

  public async readStagedEvent(eventName: string, reference: TaskEventReference, context: StoreContext): Promise<StagedTaskEvent> {
    return this.events().find(await this.requireEventScope(context), eventName, reference);
  }

  public loadEventPayload(reference: EventLocalRunReference, scope: RunProjectionScope): Record<string, unknown> {
    if (scope.deviceId !== this.options.deviceId) throw new Error('Invalid local task event target');
    return this.events().readPayload(scope, reference);
  }

  /**
   * The already accepted occurrence for this exact scope, or `undefined` only
   * when the device's own acceptance record proves there is none.
   *
   * It is strictly load-only. An unavailable or incompatible Pi module is NOT
   * evidence that a prior receipt is missing: that ambiguity must fail closed, so
   * a delivery retry can never be mistaken for a brand-new occurrence and start
   * duplicate work on a fresh scope. A scope with no committed enrollment has
   * never accepted a Run, which is why absence of the row is a truthful "none".
   */
  public async findReceipt(scope: RunProjectionScope, requestId: string): Promise<ScheduledLocalRunReceipt | undefined> {
    if (this.controller.signal.aborted || scope.deviceId !== this.options.deviceId) return undefined;
    const key = runExecutionScopeKey(scope);
    // Only a COMMITTED enrollment can hold a prior acceptance. A fresh scope whose
    // first install failed has no row, so its absence is a truthful "no receipt".
    const binding = this.read(key);
    if (!binding) return undefined;
    // An unreadable enrolled scope is ambiguous. Do not create another execution on that occurrence.
    if (!await this.access(binding, 'recovery').resolvePodContext(this.controller.signal)) {
      throw new Error('Cannot verify an enrolled Pi receipt');
    }
    const opened = await this.open(key, { binding, provisional: false }, 'load');
    // The runtime cannot answer at all: report the ambiguity instead of "no receipt".
    if (!opened) throw new Error('Cannot read an enrolled Pi receipt');
    return opened.device.scheduledReceiptForScope(requestId, scope);
  }

  /** Same occurrence lookup with the receiver-facing argument order. */
  public async findScheduledReceipt(requestId: string, scope: RunProjectionScope): Promise<ScheduledLocalRunReceipt | undefined> {
    return this.findReceipt(scope, requestId);
  }

  /**
   * Whether this installation independently approves one pending Cloud pairing.
   *
   * Cloud has already proved the owner/Pod/device/route over the authenticated
   * node channel. The device still refuses unless it holds an active task grant
   * for exactly that owner, so a stranger's pairing can never turn into local
   * authority. No token, model or invocation key is created here.
   */
  public async approvesRemotePairing(scope: RunProjectionScope, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || this.controller.signal.aborted || scope.deviceId !== this.options.deviceId) return false;
    if (!this.options.managedPairings) {
      // A Local Pod must also be one this installation verifies itself.
      const verified = await this.options.resolvePod(scope.webId, scope.podIri).catch(() => undefined);
      if (!verified || normalizeVerifiedPodRoot(verified) !== scope.podIri) return false;
    }
    const grant = await this.activeGrant(scope.webId, signal);
    signal.throwIfAborted();
    return grant !== undefined;
  }

  /**
   * Bodyless Pi continuation preflight for one enrolled owner/Pod/device scope.
   *
   * It requires the exact recorded grant and never enrolls a scope or opens the
   * Pi writer. The predecessor is read from the device's own acceptance
   * metadata, so no conversation, projection or input is created.
   */
  public async checkContinuation(input: PendingLocalRunDispatch, scope: RunProjectionScope): Promise<void> {
    const signal = this.controller.signal;
    if (signal.aborted || scope.deviceId !== this.options.deviceId) {
      throw new Error('Original device is unavailable');
    }
    const binding = this.storedBinding(runExecutionScopeKey(scope));
    if (!binding) throw new Error('Original device scope is unavailable');
    // Preflight authorizes a new turn, so it needs the same fresh ownership as
    // admission: a revoked pairing or rotated grant must fail closed here instead
    // of letting private input reach the device first.
    if (!await this.access(binding).resolvePodContext(signal)) {
      throw new Error('The original device authorization is unavailable');
    }
    signal.throwIfAborted();
    const database = this.deviceDatabase(binding);
    try {
      requireLocalPiContinuation(database, binding.scope, input);
    } finally {
      database.close();
    }
  }

  /**
   * Resolve an owner/Pod/device scope whose admission and exact grant are fresh.
   *
   * The identity comes from the authenticated context and is intersected with the
   * installation's own resolver; the caller-selected URL never becomes ownership.
   */
  private async ownerScope(context: StoreContext): Promise<RunProjectionScope | undefined> {
    const auth = context.auth as AuthContext | undefined;
    if (this.controller.signal.aborted || auth?.type !== 'solid' || auth.viaGatewayApiKey || auth.internalInvocation) {
      return undefined;
    }
    const podIri = await resolveOwnerPodBaseUrl(auth.webId, this.options.resolvePod, auth);
    return { webId: auth.webId, podIri, deviceId: this.options.deviceId };
  }

  /**
   * A managed scheduling context: current ownership plus this installation's own
   * active grant. It never reuses the caller's credential and never enrolls.
   */
  private async resolveManagedContext(scope: RunProjectionScope, signal: AbortSignal): Promise<StoreContext | undefined> {
    if (signal.aborted || scope.deviceId !== this.options.deviceId) return undefined;
    const grant = await this.activeGrant(scope.webId, signal);
    if (!grant) return undefined;
    signal.throwIfAborted();
    return this.access({ scope, grant }, 'admission').resolvePodContext(signal);
  }

  private isRemoteManagedPod(scope: RunProjectionScope): boolean {
    if (!this.options.managedPairings) return false;
    if (!this.options.localPodOrigin) return true;
    try {
      return new URL(scope.podIri).origin !== new URL(this.options.localPodOrigin).origin;
    } catch {
      return true;
    }
  }

  /** The exact durable assignment for this owner/Pod/device, grant, runner and workspace. */
  private hasTaskAssignment(task: TaskRecordData, scope: RunProjectionScope): boolean {
    if (scope.deviceId !== this.options.deviceId || taskExecutionDevice(task) !== scope.deviceId ||
        task.authBinding?.webId !== scope.webId || task.authBinding.status !== 'active' ||
        !(isPodRootWorkspace(task.workspace, scope.podIri) || isAllowedLocalFileWorkspace(task.workspace, this.isRemoteManagedPod(scope)))) return false;
    return Boolean(this.db().prepare(`
      SELECT 1 FROM pi_task_assignments WHERE scope = ? AND task = ? AND runner = ? AND workspace = ? AND grant_id = ?
    `).get(runExecutionScopeKey(scope), resolveTaskResource(scope.podIri, task.id), task.runner,
      task.workspace, task.authBinding.id));
  }

  private async requireEventScope(context: StoreContext): Promise<RunProjectionScope> {
    const scope = await this.ownerScope(context);
    if (!scope || !await this.resolveManagedContext(scope, this.controller.signal)) {
      throw new Error('Device task event requires an approved execution scope');
    }
    return scope;
  }

  private events(): LocalTaskEventStore {
    return this.taskEvents ??= new LocalTaskEventStore(this.db());
  }

  private deviceDatabase(binding: DeviceBinding): SqliteDatabase {
    const key = createHash('sha256').update(runExecutionScopeKey(binding.scope)).digest('hex');
    const file = path.join(this.options.storageRoot, key, 'device.sqlite');
    if (!existsSync(file)) throw new Error('The original Pi device has no local acceptance record');
    const database = getSqliteRuntime().openDatabase(file, { readonly: true });
    try {
      // Wait out a live writer's short commit instead of turning it into a
      // spurious negative preflight; the caller still bounds the request.
      database.exec('PRAGMA busy_timeout = 1000');
      return database;
    } catch (error) {
      database.close();
      throw error;
    }
  }

  public close(): Promise<void> {
    return this.closing ??= this.shutdown();
  }

  private async shutdown(): Promise<void> {
    this.controller.abort();
    clearInterval(this.timer);
    await Promise.allSettled([this.recovery, ...this.enrolling.values()]);
    // An owned Cloud request may still be inside its own cleanup after the abort.
    // Wait for it before any writer or state handle closes, so the callback can never
    // outlive the authority that supplied it. Aborting stops new polls, and a poll
    // queued by an already scheduled resume is drained here too.
    while (this.pairingPoll) await this.pairingPoll.catch(() => undefined);
    // Settle every owned admission, including a claimed first-use upgrade, then
    // close each distinct device exactly once.
    const settled = await Promise.allSettled([...this.opening.values()].flatMap(entry => {
      const current = this.settle(entry);
      return entry.upgrade ? [current, entry.upgrade] : [current];
    }));
    const devices = new Set(settled.flatMap(result =>
      result.status === 'fulfilled' && result.value ? [result.value] : []));
    await Promise.allSettled([...devices].map(device => device.close()));
    try { await this.runtime.close(); } finally { this.database?.close(); }
  }

  private async resume(): Promise<void> {
    const rows = this.db().prepare<{ key: string; binding: string }>('SELECT key, binding FROM pi_devices').all();
    for (const row of rows) {
      if (this.controller.signal.aborted) return;
      if (this.opening.has(row.key)) continue;
      try {
        const binding = JSON.parse(row.binding) as DeviceBinding;
        if (binding.scope.deviceId !== this.options.deviceId || runExecutionScopeKey(binding.scope) !== row.key) continue;
        // Recovery reopens committed scopes; it never creates, admits or installs one.
        if (await this.access(binding, 'recovery').resolvePodContext(this.controller.signal)) {
          await this.open(row.key, { binding, provisional: false }, 'load');
        }
      } catch {
        if (!this.controller.signal.aborted) this.logger.warn('A local Pi scope is awaiting authorized access');
      }
    }
  }

  /** Retry unconfirmed events using the current grant for their original scope. */
  private async replayTaskEvents(replay: ReplayTaskEvent): Promise<void> {
    const signal = this.controller.signal;
    for (const { scope, eventName, reference } of this.events().pending()) {
      if (signal.aborted) return;
      try {
        const context = await this.resolveManagedContext(scope, signal);
        if (!context || signal.aborted) continue;
        await replay(eventName, reference, context);
      } catch {
        if (!signal.aborted) this.logger.warn('A staged Pi task event is awaiting delivery');
      }
    }
  }

  private enroll(scope: RunProjectionScope, key: string): Promise<PendingEnrollment | undefined> {
    let request = this.enrolling.get(key);
    if (request) return request;
    request = this.prospectiveEnrollment(scope, key).finally(() => this.enrolling.delete(key));
    this.enrolling.set(key, request);
    return request;
  }

  /**
   * Resolve the binding a first writer would use WITHOUT committing it.
   *
   * A scope that already has a durable row keeps it: that row is the installation's
   * own committed enrollment and must never be replaced by a newer grant/model. A
   * genuinely fresh scope gets an in-memory binding, which `openScope` persists
   * only after its writer actually admitted the optional module. That ordering is
   * what keeps a first-install failure retryable: no row means `findReceipt` can
   * truthfully answer "no prior occurrence", so the same scheduled request may
   * install and accept exactly once.
   */
  private async prospectiveEnrollment(scope: RunProjectionScope, key: string): Promise<PendingEnrollment | undefined> {
    const existing = this.read(key);
    if (existing) return { binding: existing, provisional: false };
    const binding = await this.scopeModel(scope, this.controller.signal);
    return binding && { binding, provisional: true };
  }

  /** Commit a fresh enrollment after its writer admitted the module. */
  private commitEnrollment(key: string, binding: DeviceBinding): void {
    this.db().prepare('INSERT INTO pi_devices (key, binding) VALUES (?, ?) ON CONFLICT DO NOTHING')
      .run(key, JSON.stringify(binding));
  }

  private async scopeModel(scope: RunProjectionScope, signal: AbortSignal): Promise<DeviceBinding | undefined> {
    const grant = await this.activeGrant(scope.webId, signal);
    if (!grant) return undefined;
    const invocation = await this.access({ scope, grant }).resolveInvocation(signal);
    return invocation?.model ? { scope, grant, modelId: invocation.model } : undefined;
  }

  private async activeGrant(webId: string, signal: AbortSignal): Promise<DeviceBinding['grant'] | undefined> {
    const lease = await this.options.grants.activeFor(webId);
    signal.throwIfAborted();
    return lease && { credentialRef: lease.credentialRef, version: lease.version };
  }

  private access(binding: Pick<DeviceBinding, 'scope' | 'grant'>, mode: AccessMode = 'admission') {
    return createLocalPiDeviceAccess({
      ...binding, taskCredentials: this.options.grants,
      resolvePod: mode === 'recovery' ? this.options.recoveryPod ?? this.options.resolvePod : this.options.resolvePod,
      invocationKeys: this.options.invocationKeys,
    });
  }

  /**
   * Open one writer per enrolled scope, with ONE admission per scope.
   *
   * `admission` is the narrow opt-in for a genuinely fresh, already verified new
   * work scope: it may upgrade a strict `module_not_staged` through the canonical
   * first-use installer. Any other admission, and every recovery, receipt or
   * history lookup, joins a strict offline load and never installs. An in-flight
   * passive writer is never replaced: an authorized waiter awaits that exact
   * result and retries only genuine module absence, so concurrent callers share
   * one device and one lease.
   */
  private open(key: string, pending: PendingEnrollment, admission: WriterAdmission): Promise<OpenedDevice> {
    if (this.controller.signal.aborted) return Promise.resolve(undefined);
    const existing = this.opening.get(key);
    if (existing) {
      // Only the admission that created this entry decides whether it commits a
      // fresh enrollment; a later caller joins that same decision.
      return admission === 'first-use' ? this.upgradeOnAbsence(key, existing) : this.settle(existing);
    }
    // `entry` is assigned before any handler can observe it; the identity checks
    // below keep a strict miss from clearing a newer admission for this scope.
    let entry!: DeviceAdmission;
    const request = this.startWriter(key, pending, admission, () => this.opening.get(key) === entry);
    entry = { binding: pending.binding, request, firstUse: admission === 'first-use', provisional: pending.provisional };
    this.opening.set(key, entry);
    return this.settle(entry);
  }

  /** The admission's current device, including the one claimed upgrade. */
  private settle(entry: DeviceAdmission): Promise<OpenedDevice> {
    return entry.upgrade ?? entry.request;
  }

  /**
   * Join the exact passive writer a fresh authorized caller found in flight.
   *
   * The device already being opened is reused as is; only its genuine module
   * absence is retried, and that retry is claimed synchronously so concurrent
   * authorized callers share one installer run. Corruption, unavailability and
   * every other outcome propagate unchanged, and a closed installation never
   * acquires late.
   */
  private async upgradeOnAbsence(key: string, entry: DeviceAdmission): Promise<OpenedDevice> {
    try {
      return await this.settle(entry);
    } catch (error) {
      // Shutdown won the race: a pending absence must never become a late
      // acquisition, while any other cause keeps its own outcome.
      if (this.controller.signal.aborted) {
        throw isModuleAbsence(error) ? new Error('The local Pi device has been closed') : error;
      }
      if (entry.firstUse || !isModuleAbsence(error)) throw error;
      // Another authorized caller already replaced the failed writer; join that
      // ONE upgrade instead of starting a second.
      const current = this.opening.get(key);
      if (current && current !== entry) return this.settle(current);
      if (!entry.upgrade) {
        // The claimed upgrade is attached to this entry and re-registered, so a
        // concurrent caller joins it instead of starting a second installer run,
        // and shutdown can still close the device this upgrade opens.
        const claimed = this.startWriter(key,
          { binding: entry.binding, provisional: entry.provisional }, 'first-use', () => this.opening.get(key) === entry);
        entry.upgrade = claimed;
        this.opening.set(key, entry);
        claimed.catch(() => {
          if (entry.upgrade !== claimed) return;
          entry.upgrade = undefined;
          // A failed upgrade leaves no poisoned scope: a later authorized attempt
          // retries deliberately through a fresh strict admission.
          if (this.opening.get(key) === entry) this.opening.delete(key);
        });
      }
      return entry.upgrade;
    }
  }

  /**
   * Start the single writer for one admission.
   *
   * A device that cannot open is not cached, so a later authorized attempt can
   * deliberately retry. The clear is identity-safe: by the time a strict miss
   * settles, an authorized waiter may already have recorded its upgrade on the
   * same entry, and that newer admission must never be discarded.
   */
  private startWriter(
    key: string,
    pending: PendingEnrollment,
    admission: WriterAdmission,
    owned: () => boolean,
  ): Promise<OpenedDevice> {
    const { binding } = pending;
    // The writer only ever continues work this installation already accepted, so
    // its own Pod context reads the persisted binding. Nothing reaches this point
    // without the admission checks above, and the exact grant is re-leased here.
    const { resolvePodContext, resolveInvocation } = this.access(binding, 'recovery');
    return openLocalPiDevice({
      ...this.options,
      scope: binding.scope,
      resolvePodContext,
      gateway: {
        ...this.options.gateway, modelIds: [binding.modelId], defaultModelId: binding.modelId, resolveInvocation,
      },
    }, () => admission === 'first-use' ? this.runtime.loadFirstUse() : this.runtime.load()).then(async result => {
      if (!result) {
        if (owned()) this.opening.delete(key);
        return undefined;
      }
      // Commit only after the module admits the writer. Keep the admission
      // registered during cleanup so retries cannot race its writer lock.
      if (pending.provisional) {
        try {
          this.commitEnrollment(key, binding);
        } catch (error) {
          await result.close().catch(() => this.logger.warn('Could not close the uncommitted local Pi device'));
          throw error;
        }
      }
      this.logger.info(`Opened local Pi device with pi-durable ${result.sdkVersion}`);
      return result;
    }).catch(error => {
      if (owned()) this.opening.delete(key);
      throw error;
    });
  }

  private read(key: string): DeviceBinding | undefined {
    const row = this.db().prepare<{ binding: string }>('SELECT binding FROM pi_devices WHERE key = ?').get(key);
    return row && parseBinding(row.binding, key);
  }

  /** Read enrollment metadata without creating the scope database on a preflight. */
  private storedBinding(key: string): DeviceBinding | undefined {
    if (this.database) return this.read(key);
    const file = path.join(this.options.storageRoot, 'scopes.sqlite');
    if (!existsSync(file)) return undefined;
    const db = getSqliteRuntime().openDatabase(file, { readonly: true });
    try {
      db.exec('PRAGMA busy_timeout = 1000');
      if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pi_devices'`).get()) return undefined;
      const row = db.prepare<{ binding: string }>('SELECT binding FROM pi_devices WHERE key = ?').get(key);
      return row && parseBinding(row.binding, key);
    } finally {
      db.close();
    }
  }

  private db(): SqliteDatabase {
    if (this.database) return this.database;
    const root = this.options.storageRoot;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const stat = lstatSync(root);
    if (!stat.isDirectory()) throw new Error('Local Pi state requires a private directory');
    if (process.platform !== 'win32' && (stat.mode & 0o077)) chmodSync(root, 0o700);
    const db = getSqliteRuntime().openDatabase(path.join(root, 'scopes.sqlite'));
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS pi_devices (key TEXT PRIMARY KEY, binding TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS pi_task_assignments (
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

function parseBinding(value: string, key: string): DeviceBinding {
  const binding = JSON.parse(value) as DeviceBinding;
  if (runExecutionScopeKey(binding.scope) !== key) throw new Error('Invalid local Pi scope binding');
  return binding;
}

/** A persisted assignment key is the canonical `[webId, podIri, deviceId]` triple. */
function parseExecutionScope(key: string): RunProjectionScope | undefined {
  try {
    const parsed = JSON.parse(key) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 3 || parsed.some(value => typeof value !== 'string')) return undefined;
    const [webId, podIri, deviceId] = parsed as [string, string, string];
    return { webId, podIri, deviceId };
  } catch {
    return undefined;
  }
}

/** A Pi workspace is the selected Pod root or one of its own resources, never another Pod. */
function isPodRootWorkspace(workspace: string, podIri: string): boolean {
  if (typeof workspace !== 'string' || !workspace.startsWith(new URL(podIri).href)) return false;
  try {
    const url = new URL(workspace);
    return url.origin === new URL(podIri).origin && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** Paths on case-insensitive filesystems (APFS/NTFS) compare case-folded. */
function comparablePath(value: string): string {
  return process.platform === 'darwin' || process.platform === 'win32' ? value.toLowerCase() : value;
}

/** Filesystem identity (`dev:ino`) that survives case folding, Unicode normalization and aliases. */
function pathIdentity(target: string): string {
  const stat = statSync(target, { bigint: true });
  return `${stat.dev}:${stat.ino}`;
}

/**
 * A local `file://` workspace is allowed only when it resolves strictly inside
 * the user's home or tmp directory and is not a sensitive configuration path.
 * Managed pairings never accept a local file workspace.
 *
 * Sensitive paths are denied both by case-folded string prefix and by each
 * directory's `dev:ino` identity along the workspace's ancestor chain, because
 * `realpathSync` on a case-insensitive filesystem can preserve the caller's
 * casing (`/Users/x/.SSH` stays `.SSH`) and normalization/aliases can present
 * the same directory under another spelling.
 */
export function isAllowedLocalFileWorkspace(workspace: string, managedPairings?: boolean): boolean {
  if (managedPairings) return false;
  if (typeof workspace !== 'string' || !workspace.startsWith('file://')) return false;
  try {
    const parsed = new URL(workspace);
    if (parsed.protocol !== 'file:' || parsed.username || parsed.password
        || (parsed.hostname !== '' && parsed.hostname !== 'localhost')
        || parsed.search || parsed.hash) return false;
    const rawPath = fileURLToPath(parsed);
    if (!statSync(rawPath).isDirectory()) return false;
    const canonical = realpathSync(rawPath);
    const canonicalHome = realpathSync(os.homedir());
    const canonicalTmp = realpathSync(os.tmpdir());
    const comparableCanonical = comparablePath(canonical);
    const comparableHome = comparablePath(canonicalHome);
    const comparableTmp = comparablePath(canonicalTmp);
    const strictlyInside = (root: string) => comparableCanonical.startsWith(root + path.sep);
    if (!(strictlyInside(comparableHome) || strictlyInside(comparableTmp))) return false;
    const deniedTargets: string[] = [];
    const deniedIdentities = new Set<string>();
    for (const rel of ['.ssh', '.gnupg', '.aws', '.kube', path.join('.config', 'xpod')]) {
      const denied = path.join(canonicalHome, rel);
      deniedTargets.push(comparablePath(denied));
      if (existsSync(denied)) {
        deniedTargets.push(comparablePath(realpathSync(denied)));
        deniedIdentities.add(pathIdentity(denied));
      }
    }
    for (const denied of deniedTargets) {
      if (comparableCanonical === denied || comparableCanonical.startsWith(denied + path.sep)) return false;
    }
    // Walk the ancestor chain: an alias of a denied directory keeps its identity
    // even when its spelling shares no prefix with the canonical denied path.
    for (let cur = canonical; ;) {
      if (deniedIdentities.has(pathIdentity(cur))) return false;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return true;
  } catch {
    return false;
  }
}
