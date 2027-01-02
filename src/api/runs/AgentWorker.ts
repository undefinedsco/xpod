import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { AgentWorkerAnnouncement, resolveDefaultDeviceLabel } from './AgentWorkerAnnouncement';
import {
  AGENT_WORKER_GRANT_VERSION, agentWorkerCredentialRef, createAgentWorkerPodAccess, type AgentWorkerLogin,
} from './AgentWorkerPodAccess';
import { cancelRun } from './RunCancellation';
import {
  approvedModelsForExecutor, loadApprovedNativeAcpReview, readNativeAcpReviewDocument,
  type ManagedWorkspaceResolver, type NativeAcpReviewDocument,
} from './ApprovedNativeAcpReview';
import { createApprovalJudge, type ApprovalJudge, type JudgeModels } from './ApprovalJudge';
import { GroupAssistant } from './GroupAssistant';
import { createGroupQuestions } from './GroupQuestions';
import { createAssistantJudgeModels, createDecisionJudgeModels } from './AssistantJudgeModels';
import { AgentProcessSupervisor } from './AgentProcessSupervisor';
import { parseRunnerReference } from './AgentRuntimeTypes';
import { readExecutorReply, type ReplyUnavailable } from './AgentWorkerReply';
import { createReviewedAcpInstallation, nativeAcpRuntimeRoot } from './createReviewedAcpInstallation';
import { InstalledAcpDevices, nativeAcpDeviceStorageRoot, type LocalAcpInstallation } from './InstalledAcpDevices';
import { LocalStorageLock, LocalStorageLockBusyError } from './PiDurableStorageLock';
import { extractAcpWorkerTaskPolicy } from './LocalAcpRunDevice';
import { PodDocumentChanges } from './PodDocumentChanges';
import { SuperAgentBindingSync } from './SuperAgentBindingSync';
import { SuperAgentUpdates } from './SuperAgentUpdates';
import {
  isCopyWorkspace, RepositoryWork, type FinalizeOutcome, type PrepareOutcome, type RepositoryWorkStep,
} from './RepositoryWork';
import { WorkCopyPodStore } from './WorkCopyPodStore';
import { WorkCopyRepositoryRegistry } from './WorkCopyRepositoryRegistry';
import type { RunProjectionScope } from './RunProjectionOutbox';
import type { TaskCredentialSource } from '../ai-gateway/pod/OwnerPodAccess';
import { normalizeVerifiedPodRoot, type PodBaseUrlResolver } from '../ai-gateway/pod/PodBaseUrlResolver';
import { PodChatKitStore } from '../chatkit/pod-store';
import type { StoreContext } from '../chatkit/store';
import { TaskStatus } from '../tasks/schema';
import { generateTaskResourceId, hasEndedTaskStatus, taskExecutionDevice, type TaskRecordData } from '../tasks/store';
import { TaskAuthBindingService } from '../tasks/TaskAuthBinding';
import { TaskService } from '../tasks/TaskService';

export { AGENT_WORKER_GRANT_VERSION, agentWorkerCredentialRef, type AgentWorkerLogin };
const EXECUTOR_RETRY_MS = 60_000;
/** Longer than one pass of the device restoring its scopes, so two reads never fall into the same pass. */
const REPLY_RETRY_MS = 20_000;
/** How many times the executor's reply is read before the task is settled without it. */
export const REPLY_READ_ATTEMPTS = 3;

export interface AgentWorkerOptions {
  /** Private directory holding the approval file and this worker's own state. */
  root: string;
  login: AgentWorkerLogin;
  report(message: string): void;
  supervisor?: Pick<AgentProcessSupervisor, 'launch'>;
  /** Test seam: judges the requests the owner leaves to the assistant; asks the owner's own models when absent. */
  approvalJudge?: ApprovalJudge;
  assistantModels?: JudgeModels;
  /** Pause before an executor that could not start is checked again. */
  executorRetryMs?: number;
  /** Least pause between two reads of a finished execution's reply. */
  replyRetryMs?: number;
  /** Starts the prepare commands and git checks of work copies; the system sandbox when absent. */
  workCopySupervisor?: Pick<AgentProcessSupervisor, 'launch'> & Partial<Pick<AgentProcessSupervisor, 'getCapability'>>;
  /** How often saved copies are reclaimed and state reports are retried. */
  workCopyMaintenanceMs?: number;
  /** Test seam: the fetch the state of copies is written to the Pod with; the worker's own login when absent. */
  workCopyPodFetch?: () => Promise<typeof fetch | undefined>;
  /** Least pause before a copy that could not be made is tried again. */
  workCopyPrepareRetryMs?: number;
  /** Least pause before the changes of a copy are saved again after saving failed. */
  workCopySaveRetryMs?: number;
  /** Test seams for the clock of the work copy retention and for crashes between the steps of one copy. */
  workCopyNow?: () => number;
  workCopyFault?: (step: RepositoryWorkStep) => void | Promise<void>;
}

/** How often copies that have been saved long enough are reclaimed, and failed state reports are sent again. */
const COPY_MAINTENANCE_MS = 5 * 60_000;
/** Least pause before the changes of a copy are saved again after saving failed. */
const SAVE_RETRY_MS = 60_000;
/** Least pause before a copy that could not be made (no room, a missing baseline) is tried again. */
const PREPARE_RETRY_MS = 30_000;

interface OpenedDevices {
  openedAt: number;
  review: NativeAcpReviewDocument;
  fingerprint: string;
  scope: RunProjectionScope;
  installation: LocalAcpInstallation;
  devices: InstalledAcpDevices;
  tasks: TaskService;
  approvedWorkspaces: NonNullable<LocalAcpInstallation['taskWorkspaces']>;
  announcement: AgentWorkerAnnouncement;
}

/** The device-side Task created for one offer. The same offer always names the same Task, so taking it twice cannot run it twice. */
export function offeredTaskExecutionKey(offerId: string, deviceId: string): string {
  return `offer_${createHash('sha256').update(`${deviceId}\0${taskFragment(offerId)}`).digest('hex').slice(0, 32)}`;
}

/**
 * Takes Tasks the owner offered to this device from their Pod and runs them
 * with the executors and directories approved in the private review file.
 *
 * It has no server, port or scheduler: the owner's login reads and writes the
 * Pod, and the approved device runtime does everything else, including the
 * owner's permission answers and sign-in from another device.
 */
export class AgentWorker {
  private readonly store: PodChatKitStore;
  private readonly bindings: TaskAuthBindingService;
  private readonly taskCredentials: TaskCredentialSource;
  private readonly resolvePod: PodBaseUrlResolver;
  private readonly podFetch: () => Promise<typeof fetch | undefined>;
  private readonly taskChanges: PodDocumentChanges;
  private readonly unrelated = new Set<string>();
  private readonly started = new Set<string>();
  private readonly stopped = new Set<string>();
  private readonly reported = new Map<string, string>();
  /** Reads of a finished execution's reply that could not be completed yet, by offer. */
  private readonly replyReads = new Map<string, { count: number; at: number }>();
  private opened?: OpenedDevices;
  private repositoryWork?: Promise<RepositoryWork>;
  private workLookup: Promise<unknown> = Promise.resolve();
  /** Copies being made in the background, by offer: a long prepare command must not hold up every other task. */
  private readonly preparations = new Map<string, { outcome?: PrepareOutcome | Error }>();
  private readonly prepareRetries = new Map<string, number>();
  private readonly saveFailures = new Map<string, { at: number; outcome: FinalizeOutcome }>();
  private lastMaintenance = 0;
  private readonly assistantModels: JudgeModels;
  private readonly groupAssistant: GroupAssistant;
  private superAgentBindingSync?: SuperAgentBindingSync;
  private superAgentUpdates?: SuperAgentUpdates;

  private constructor(private readonly options: AgentWorkerOptions, private readonly lock: LocalStorageLock) {
    const { login } = options;
    const access = createAgentWorkerPodAccess(login);
    const podIri = access.podIri;
    this.taskCredentials = access.taskCredentials;
    this.resolvePod = access.resolvePod;
    this.store = new PodChatKitStore({ podAccess: access.podAccess, podBaseUrlResolver: this.resolvePod });
    this.podFetch = access.podFetch;
    this.taskChanges = new PodDocumentChanges({
      topic: new URL('.data/task/index.ttl', podIri).href, podFetch: this.podFetch,
    });
    this.bindings = new TaskAuthBindingService({
      repository: this.store, podBaseUrlResolver: this.resolvePod, taskCredentials: this.taskCredentials,
    });
    this.assistantModels = options.assistantModels ?? createAssistantJudgeModels({
      login, assistantModel: async signal => {
        const opened = this.opened;
        const context = opened && await opened.installation.resolveContext(opened.scope, signal);
        return context && this.store.readAssistantModel(context);
      },
    });
    this.groupAssistant = new GroupAssistant({
      login, models: this.assistantModels, podFetch: this.podFetch, report: message => options.report(message),
      questions: createGroupQuestions({ login, podFetch: this.podFetch }),
    });
  }

  public static async open(options: AgentWorkerOptions): Promise<AgentWorker> {
    const lock = await LocalStorageLock.acquire(options.root).catch(error => {
      if (error instanceof LocalStorageLockBusyError) throw new Error('Another xpod worker is already running on this machine');
      throw error;
    });
    const worker = new AgentWorker(options, lock);
    try {
      await worker.openDevices();
      worker.groupAssistant.start();
      worker.startSuperAgentUpdates();
      return worker;
    } catch (error) {
      await worker.close();
      throw error;
    }
  }

  public async close(): Promise<void> {
    try {
      await this.groupAssistant.close();
      await this.superAgentBindingSync?.close();
      await this.superAgentUpdates?.close();
      await this.taskChanges.close();
      await this.opened?.devices.close();
      await (await this.repositoryWork?.catch(() => undefined))?.close();
    } finally {
      await this.lock.release();
    }
  }

  private startSuperAgentUpdates(): void {
    const { root, login, report } = this.options;
    const deviceId = this.opened!.scope.deviceId;
    this.superAgentBindingSync = new SuperAgentBindingSync({
      login, root: path.join(root, 'superagent-binding-sync'), deviceId, podFetch: this.podFetch,
      report: message => report(message),
    });
    this.superAgentBindingSync.start();
    this.superAgentUpdates = new SuperAgentUpdates({
      login, root: path.join(root, 'superagent-updates'), deviceId, podFetch: this.podFetch,
      report: message => report(message),
    });
    this.superAgentUpdates.start();
  }

  /** Pauses between two polls, and ends early when the owner's Tasks change. */
  public async waitForTasks(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    await this.taskChanges.wait(timeoutMs, signal);
  }

  /** One pass over the owner's Tasks: finish, stop, then take. Every step can be repeated after an interruption. */
  public async poll(): Promise<void> {
    const opened = this.opened;
    if (!opened) return this.openDevices();
    const reviewChanged = await this.reviewFingerprint() !== opened.fingerprint;
    const context = await opened.devices.managedTaskContextFor(opened.scope);
    if (!context) throw new Error('The approval or the login no longer opens this Pod');
    await this.announce(opened);
    const listed = await this.store.listTasks({}, context);
    const statuses = new Map(listed.map(task => [ taskFragment(task.id), task.status ]));
    const titles = new Map(listed.map(task => [ taskFragment(task.id), task.title ]));
    const offers: TaskRecordData[] = [];
    let busy = false;
    for (const { id, status } of listed) {
      if (hasEndedTaskStatus(status) || this.unrelated.has(id)) continue;
      // A collection read can leave out inline metadata, so each candidate is read on its own once.
      const task = await this.store.loadCommittedTask(id, context);
      if (task.metadata?.executionDeviceId === opened.scope.deviceId) {
        offers.push(task);
      } else if (taskExecutionDevice(task) === opened.scope.deviceId) {
        busy = true;
        await this.stopCancelledOffer(task, statuses, context);
      } else {
        this.unrelated.add(id);
      }
    }
    // An executor is only checked while opening, and may just have waited for its proxy or an installation.
    const retryExecutors = this.unavailableExecutors(opened).length > 0 &&
      Date.now() - opened.openedAt >= (this.options.executorRetryMs ?? EXECUTOR_RETRY_MS);
    if ((reviewChanged || retryExecutors) && !busy) {
      await opened.devices.close();
      this.opened = undefined;
      await this.openDevices();
      return;
    }
    for (const offer of offers) {
      try {
        await this.reconcileOffer(offer, opened, statuses, reviewChanged, context);
        this.reported.delete(`error:${offer.id}`);
      } catch (error) {
        this.reportOnce(`error:${offer.id}`, `${offer.title ?? offer.id}: ${messageOf(error)}. Trying again.`);
      }
    }
    try {
      await this.maintainCopies(opened, statuses, titles);
      this.reported.delete('copies');
    } catch (error) {
      this.reportOnce('copies', `Work copies could not be looked after: ${messageOf(error)}. Trying again.`);
    }
  }

  /**
   * The copies of tasks whose offer no one reconciles any more (cancelled, or deleted) are saved and marked like
   * the others, and saved copies past their retention are reclaimed. Both can be repeated after an interruption.
   */
  private async maintainCopies(opened: OpenedDevices, statuses: Map<string, string>, titles: Map<string, string | undefined>): Promise<void> {
    const work = await this.repositoryWorkFor(opened.scope.deviceId, opened.scope.podIri);
    if (!work) return;
    await work.refresh();
    for (const copy of await work.readyCopies()) {
      const offerStatus = statuses.get(taskFragment(copy.taskId));
      if (offerStatus !== undefined && !hasEndedTaskStatus(offerStatus)) continue;
      const executionStatus = statuses.get(taskFragment(generateTaskResourceId(`task_${offeredTaskExecutionKey(copy.taskId, opened.scope.deviceId)}`)));
      // A run that is still stopping keeps its copy; so does a copy that is only being prepared.
      if ((executionStatus !== undefined && !hasEndedTaskStatus(executionStatus)) || this.preparations.has(copy.taskId)) continue;
      const outcome = await this.saveCopy(work, copy.taskId, titles.get(taskFragment(copy.taskId)));
      if (outcome.status === 'unsaved') {
        this.reportOnce(`save:${copy.copyId}`, `${titles.get(taskFragment(copy.taskId)) ?? copy.taskId}: changes were not saved: ${outcome.reason}. The work copy is kept on this device.`);
      } else {
        this.reported.delete(`save:${copy.copyId}`);
      }
    }
    if (Date.now() - this.lastMaintenance >= (this.options.workCopyMaintenanceMs ?? COPY_MAINTENANCE_MS)) {
      this.lastMaintenance = Date.now();
      await work.maintain();
    }
  }

  /** Saves a copy's changes; after a failure it waits before trying again, so a broken copy does not keep git busy. */
  private async saveCopy(work: RepositoryWork, taskId: string, title: string | undefined): Promise<FinalizeOutcome> {
    const failed = this.saveFailures.get(taskId);
    if (failed && Date.now() - failed.at < (this.options.workCopySaveRetryMs ?? SAVE_RETRY_MS)) return failed.outcome;
    const outcome = await work.finalize({ taskId, title });
    if (outcome.status === 'unsaved') this.saveFailures.set(taskId, { at: Date.now(), outcome });
    else this.saveFailures.delete(taskId);
    return outcome;
  }

  private async openDevices(): Promise<void> {
    const { root, login } = this.options;
    const fingerprint = await this.reviewFingerprint();
    const review = fingerprint === undefined ? undefined : JSON.parse(fingerprint) as NativeAcpReviewDocument;
    const approved = review?.scopes.find(scope => scope.webId === login.webId &&
      normalizeVerifiedPodRoot(scope.podIri) === normalizeVerifiedPodRoot(login.podIri));
    const repositories = review ? (await WorkCopyRepositoryRegistry.load(root, review.deviceId)).list() : [];
    if (!review || fingerprint === undefined || !approved || (!approved.workspaces.length && repositories.length === 0)) {
      throw new Error('No directory is approved for this login. Run: xpod worker allow <directory>');
    }
    const podIri = normalizeVerifiedPodRoot(login.podIri);
    // Work copies are made on demand; nothing exists on disk for a device that registered no repository.
    const managedWorkspaces: ManagedWorkspaceResolver = {
      resolve: async input => isCopyWorkspace(podIri, input.workspace)
        ? (await this.repositoryWorkFor(review.deviceId, podIri))?.resolve(input) : undefined,
      harnesses: async () => (await this.repositoryWorkFor(review.deviceId, podIri))?.harnesses() ?? [],
    };
    const loaded = await loadApprovedNativeAcpReview({
      storageRoot: root, deviceId: review.deviceId, resolvePod: this.resolvePod, taskCredentials: this.taskCredentials,
      podGrants: this.store, managedWorkspaces,
    });
    if (!loaded?.taskWorkspaces) throw new Error('The approval file could not be read');
    const installation = await createReviewedAcpInstallation({
      ...loaded, storageRoot: nativeAcpRuntimeRoot(root), ...(this.options.supervisor && { supervisor: this.options.supervisor }),
    });
    const scope = { webId: login.webId, podIri: normalizeVerifiedPodRoot(login.podIri), deviceId: review.deviceId };
    const devices = new InstalledAcpDevices({
      storageRoot: nativeAcpDeviceStorageRoot(root), deviceId: review.deviceId, installation,
      pod: this.store, resolvePod: this.resolvePod,
      ownsRemoteTaskScope: async (webId, podIri) => webId === scope.webId && normalizeVerifiedPodRoot(podIri) === scope.podIri,
      authorizeScheduledTask: async (task, context) => Boolean(task.authBinding &&
        await this.bindings.resolveRunContext(task.authBinding.id, context)),
      approvalJudge: this.options.approvalJudge ?? createApprovalJudge({ models: createDecisionJudgeModels({
        login,
        decisionModel: async signal => {
          const context = await installation.resolveContext(scope, signal);
          return context && this.store.readDecisionModel(context);
        },
        assistantModel: async signal => {
          const context = await installation.resolveContext(scope, signal);
          return context && this.store.readAssistantModel(context);
        },
      }) }),
      resolveTaskPolicy: async ({ taskId, context }) => {
        const task = await this.store.loadCommittedTask(taskId, context);
        return extractAcpWorkerTaskPolicy(task?.metadata);
      },
    });
    const deviceLabel = resolveDefaultDeviceLabel();
    this.started.clear();
    this.opened = {
      openedAt: Date.now(), review, fingerprint, scope, installation, devices, approvedWorkspaces: loaded.taskWorkspaces,
      announcement: new AgentWorkerAnnouncement({ podIri: scope.podIri, deviceId: scope.deviceId, deviceLabel, podFetch: this.podFetch }),
      tasks: new TaskService({
        store: this.store, bindExecutionDevice: devices.bindTaskExecution,
        resolveScheduledDevice: devices.resolveScheduledDevice.bind(devices),
      }),
    };
    const unavailable = this.unavailableExecutors(this.opened);
    for (const { id } of review.executors) {
      const executor = unavailable.find(({ runner }) => runner === `acp:${id}`);
      if (!executor) this.reported.delete(`executor:${id}`);
      else this.reportOnce(`executor:${id}`, `${executor.runner} cannot start${executor.reason ? `: ${executor.reason.code}` : ''}`);
    }
    devices.start();
  }

  /** The repository work of this device, started the first time a repository is registered or a copy already exists. */
  private repositoryWorkFor(deviceId: string, podIri: string): Promise<RepositoryWork | undefined> {
    const lookup = this.workLookup.then(() => this.openRepositoryWork(deviceId, podIri));
    this.workLookup = lookup.then(() => undefined, () => undefined);
    return lookup;
  }

  private async openRepositoryWork(deviceId: string, podIri: string): Promise<RepositoryWork | undefined> {
    if (this.repositoryWork) return this.repositoryWork;
    const { root, login } = this.options;
    const registered = (await WorkCopyRepositoryRegistry.load(root, deviceId)).list().length > 0;
    if (!registered && !existsSync(path.join(root, 'work-copies', 'ledger'))) return undefined;
    const opening = RepositoryWork.open({
      root, deviceId, podIri, report: message => this.options.report(message),
      supervisor: this.options.workCopySupervisor ?? new AgentProcessSupervisor(),
      podStore: new WorkCopyPodStore({ webId: login.webId, podUrl: podIri, fetch: this.options.workCopyPodFetch ?? this.podFetch }, deviceId),
      now: this.options.workCopyNow, fault: this.options.workCopyFault,
    });
    this.repositoryWork = opening;
    opening.catch(() => { this.repositoryWork = undefined; });
    return opening;
  }

  private unavailableExecutors({ installation, review }: OpenedDevices) {
    return (installation.registry.taskExecutorStatuses?.() ?? []).filter(executor =>
      !executor.probed && review.executors.some(({ id }) => executor.runner === `acp:${id}`));
  }

  private async reviewFingerprint(): Promise<string | undefined> {
    const review = await readNativeAcpReviewDocument(this.options.root);
    return review ? JSON.stringify(review) : undefined;
  }

  /** Tasks can be taken without an announcement, so a failed one only waits for the next poll. */
  private async announce({ announcement, approvedWorkspaces, installation, review, scope }: OpenedDevices): Promise<void> {
    try {
      const approved = await approvedWorkspaces(scope, AbortSignal.timeout(30_000));
      await announcement.publish(approved.flatMap(({ workspace, runner }) => {
        const executor = review.executors.find(({ id }) => runner === `acp:${id}`);
        const type = parseRunnerReference(runner)?.type;
        if (!executor || !type || type === 'pi' || !installation.registry.hasProbedRuntime(type)) return [];
        const models = approvedModelsForExecutor(executor);
        return models.length === 0
          ? [ { workspace, runner } ]
          : models.map(model => ({ workspace, runner, model }));
      }));
      this.reported.delete('announce');
    } catch (error) {
      this.reportOnce('announce', `Other devices cannot see this machine's directories yet: ${messageOf(error)}. Trying again.`);
    }
  }

  private async stopCancelledOffer(task: TaskRecordData, statuses: Map<string, string>, context: StoreContext): Promise<void> {
    const parent = task.metadata?.parentTaskId;
    if (typeof parent !== 'string' || statuses.get(taskFragment(parent)) !== TaskStatus.CANCELLED || this.stopped.has(task.id)) return;
    const [ run ] = await this.store.listRuns({ task: task.id, limit: 1 }, context);
    if (!run) return;
    await cancelRun({ store: this.store, runId: run.id, context, resourceIri: record => record.id });
    this.stopped.add(task.id);
    this.options.report(`Stopping ${task.title ?? task.id}: it was cancelled`);
  }

  private async reconcileOffer(offer: TaskRecordData, opened: OpenedDevices, statuses: Map<string, string>,
    reviewChanged: boolean, context: StoreContext): Promise<void> {
    const { devices, review, scope } = opened;
    const label = offer.title ?? offer.id;
    const key = offeredTaskExecutionKey(offer.id, scope.deviceId);
    const executionId = generateTaskResourceId(`task_${key}`);
    const executionStatus = statuses.get(taskFragment(executionId));
    if (hasEndedTaskStatus(executionStatus)) {
      const status = executionStatus as TaskRecordData['status'];
      const previous = this.replyReads.get(offer.id);
      // A poll woken early by a Pod change must not use up the attempts.
      if (previous && Date.now() - previous.at < (this.options.replyRetryMs ?? REPLY_RETRY_MS)) return;
      // What the task did is saved before its result is final, so a result never claims work that was lost.
      let saved: FinalizeOutcome | undefined;
      if (offer.repository) {
        const work = await this.repositoryWorkFor(scope.deviceId, scope.podIri);
        saved = work && await this.saveCopy(work, offer.id, offer.title);
        if (saved?.status === 'unsaved') {
          return this.blockOffer(offer, `Changes were not saved: ${saved.reason}. The work copy is kept on this device.`, context);
        }
      }
      const result = await this.describeResult(executionId, status, opened, context);
      const notes = saved ? [ result.notes, describeSaved(saved) ].join('\n\n') : result.notes;
      const { unavailable } = result;
      const reads = (previous?.count ?? 0) + 1;
      if (unavailable?.retryable && reads < REPLY_READ_ATTEMPTS) {
        // The task stays active, so a later poll reads again without running anything twice.
        this.replyReads.set(offer.id, { count: reads, at: Date.now() });
        this.reportOnce(`reply:${offer.id}`,
          `${label}: reply unavailable: ${unavailable.cause}. Trying again (${reads}/${REPLY_READ_ATTEMPTS}).`);
        return;
      }
      this.replyReads.delete(offer.id);
      this.reported.delete(`reply:${offer.id}`);
      if (await this.store.settleOfferedTask(offer.id, { status, notes }, context)) {
        this.options.report(`${label}: ${status}${unavailable ? `. Reply unavailable: ${unavailable.cause}` : ''}`);
      }
      return;
    }
    if (this.started.has(offer.id)) return;

    const unfinished = textList(offer.metadata?.dependsOnTaskIds).filter(id => statuses.get(taskFragment(id)) !== TaskStatus.COMPLETED);
    if (unfinished.length > 0) {
      this.reportOnce(`wait:${offer.id}`, `${label} is waiting for ${unfinished.join(', ')}`);
      return;
    }
    if (offer.repository) return this.startRepositoryOffer(offer, opened, executionId, key, context);
    const target = await this.approvedTarget(offer, opened);
    if (typeof target === 'string') {
      // The owner may just have approved it; the changed file is loaded once running work ends.
      if (reviewChanged) return;
      return this.blockOffer(offer, target, context);
    }
    const runner = parseRunnerReference(target.runner);
    if (runner?.protocol !== 'acp' || runner.type === 'pi' || !opened.installation.registry.hasProbedRuntime(runner.type)) {
      return this.blockOffer(offer, `${target.runner} cannot start on this device`, context);
    }
    const agent = await devices.managedTaskAgent(context, scope.deviceId);
    if (!agent) throw new Error('The login no longer opens this Pod');
    // This write is also the last check that the offer was not cancelled meanwhile.
    if (!await this.store.settleOfferedTask(offer.id, {
      status: TaskStatus.ACTIVE, notes: `Running on ${review.deviceId} as ${executionId}`,
    }, context)) return;
    const policy = extractAcpWorkerTaskPolicy(offer.metadata);
    await opened.tasks.createTask({
      prompt: offeredPrompt(offer), ...(offer.title && { title: offer.title }),
      workspace: target.workspace, runner: target.runner, agentRole: 'worker', parentTaskId: offer.id,
      executionDeviceId: scope.deviceId, idempotencyKey: key, ...agent.binding,
      ...(policy ? {
        metadata: {
          ...(policy.model ? { model: policy.model } : {}),
          ...(policy.modelTier ? { modelTier: policy.modelTier } : {}),
          ...(policy.swarmRole ? { swarmRole: policy.swarmRole } : {}),
          ...(policy.ownedPaths?.length ? { ownedPaths: policy.ownedPaths } : {}),
        },
      } : {}),
    }, agent.context);
    this.started.add(offer.id);
    this.options.report(`${label}: started in ${target.workspace}`);
  }

  /** Tells the owner, who may be on another device, what the offer waits for. A later pass still takes it. */
  private async blockOffer(offer: TaskRecordData, reason: string, context: StoreContext): Promise<void> {
    if (offer.status === TaskStatus.BLOCKED && offer.notes === reason) return;
    if (await this.store.settleOfferedTask(offer.id, { status: TaskStatus.BLOCKED, notes: reason }, context)) {
      this.options.report(`${offer.title ?? offer.id} is blocked: ${reason}`);
    }
  }

  /** The approved directory and executor for one offer, or the reason the owner has to act. */
  private async approvedTarget(offer: TaskRecordData, opened: OpenedDevices): Promise<{ workspace: string; runner: string } | string> {
    if (!offer.workspace) return 'This task names no workspace';
    const approved = await opened.approvedWorkspaces(opened.scope, AbortSignal.timeout(30_000));
    const requested = offer.metadata?.runner;
    const target = approved.find(entry => entry.workspace === workspaceUri(offer.workspace) &&
      (typeof requested !== 'string' || entry.runner === requested));
    if (!target) {
      return `${typeof requested === 'string' ? `${requested} in ` : ''}${offer.workspace} is not approved on this device`;
    }
    return this.unapprovedModel(offer, target.runner, opened) ?? target;
  }

  /** Why the model the task asks for is not one the owner approved for this runner, if it is not. */
  private unapprovedModel(offer: TaskRecordData, runner: string, opened: OpenedDevices): string | undefined {
    const model = offer.metadata?.model;
    if (typeof model !== 'string') return undefined;
    const executor = opened.review.executors.find(({ id }) => runner === `acp:${id}`);
    const approvedModels = executor ? approvedModelsForExecutor(executor) : [];
    if (approvedModels.includes(model)) return undefined;
    return `Model ${model} is not approved on this device${approvedModels.length ? `; it runs ${approvedModels.join(', ')}` : ''}`;
  }

  /**
   * A task that names a repository: the device checks its own registration, makes a copy in the background, and
   * runs the task there. The workspace of the run is the copy's, never anything the task wrote.
   */
  private async startRepositoryOffer(offer: TaskRecordData, opened: OpenedDevices, executionId: string, key: string,
    context: StoreContext): Promise<void> {
    const { scope, review } = opened;
    const label = offer.title ?? offer.id;
    const work = await this.repositoryWorkFor(scope.deviceId, scope.podIri);
    const repository = work?.repository(offer.repository ?? '');
    if (!work || !repository) {
      return this.blockOffer(offer, 'This repository is not registered on this device. Run: xpod worker repo add <directory>', context);
    }
    await work.refresh();
    const requested = offer.metadata?.runner;
    const allowed = repository.harnesses.map(harness => `acp:${harness}`)
      .filter(runner => review.executors.some(({ id }) => runner === `acp:${id}`));
    const runnerName = typeof requested === 'string' ? requested
      : allowed.find(candidate => {
        const reference = parseRunnerReference(candidate);
        return reference?.protocol === 'acp' && reference.type !== 'pi' && opened.installation.registry.hasProbedRuntime(reference.type);
      }) ?? allowed[0];
    if (!runnerName || !repository.harnesses.some(harness => runnerName === `acp:${harness}`)) {
      return this.blockOffer(offer, `${runnerName ?? 'This runner'} is not allowed for this repository on this device`, context);
    }
    const runner = parseRunnerReference(runnerName);
    if (!allowed.includes(runnerName) || runner?.protocol !== 'acp' || runner.type === 'pi' || !opened.installation.registry.hasProbedRuntime(runner.type)) {
      return this.blockOffer(offer, `${runnerName} cannot start on this device`, context);
    }
    const wrongModel = this.unapprovedModel(offer, runnerName, opened);
    if (wrongModel) return this.blockOffer(offer, wrongModel, context);

    const preparation = this.preparations.get(offer.id);
    if (!preparation) {
      const retryAt = this.prepareRetries.get(offer.id);
      if (retryAt !== undefined && Date.now() < retryAt) return;
      this.prepareRetries.delete(offer.id);
      const started: { outcome?: PrepareOutcome | Error } = {};
      this.preparations.set(offer.id, started);
      void work.prepare({ taskId: offer.id, repository: offer.repository!, baseRef: offer.baseRef, runner: runnerName })
        .then(outcome => { started.outcome = outcome; }, (error: unknown) => { started.outcome = error instanceof Error ? error : new Error(String(error)); });
      this.reportOnce(`prepare:${offer.id}`, `${label}: preparing a copy of the repository`);
      return;
    }
    const outcome = preparation.outcome;
    if (!outcome) return;
    this.preparations.delete(offer.id);
    if (outcome instanceof Error) throw outcome;
    if (outcome.status !== 'ready') {
      // A later pass prepares again: the owner may have freed room or fixed the repository.
      this.reported.delete(`prepare:${offer.id}`);
      this.prepareRetries.set(offer.id, Date.now() + (this.options.workCopyPrepareRetryMs ?? PREPARE_RETRY_MS));
      return this.blockOffer(offer, outcome.reason, context);
    }
    const agent = await opened.devices.managedTaskAgent(context, scope.deviceId);
    if (!agent) throw new Error('The login no longer opens this Pod');
    // This write is also the last check that the offer was not cancelled meanwhile.
    if (!await this.store.settleOfferedTask(offer.id, {
      status: TaskStatus.ACTIVE, notes: `Running on ${review.deviceId} as ${executionId}`,
    }, context)) return;
    const policy = extractAcpWorkerTaskPolicy(offer.metadata);
    await opened.tasks.createTask({
      prompt: offeredPrompt(offer), ...(offer.title && { title: offer.title }),
      workspace: outcome.workspace, runner: runnerName, agentRole: 'worker', parentTaskId: offer.id,
      executionDeviceId: scope.deviceId, idempotencyKey: key, ...agent.binding,
      ...(policy ? {
        metadata: {
          ...(policy.model ? { model: policy.model } : {}),
          ...(policy.modelTier ? { modelTier: policy.modelTier } : {}),
          ...(policy.swarmRole ? { swarmRole: policy.swarmRole } : {}),
          ...(policy.ownedPaths?.length ? { ownedPaths: policy.ownedPaths } : {}),
        },
      } : {}),
    }, agent.context);
    this.started.add(offer.id);
    this.options.report(`${label}: started in a copy of the repository`);
  }

  /** The owner's own record of the outcome. The conversation itself stays with the agent on this device. */
  private async describeResult(executionId: string, status: string, opened: OpenedDevices, context: StoreContext):
  Promise<{ notes: string; unavailable?: ReplyUnavailable }> {
    const summary = `Finished on ${opened.scope.deviceId} with status ${status} (${executionId})`;
    if (status === TaskStatus.CANCELLED) return { notes: summary };
    const { body, unavailable } = await readExecutorReply({
      store: this.store, devices: opened.devices, executionId, scope: opened.scope, context,
    });
    return { notes: [ summary, ...body ].join('\n\n'), ...(unavailable && { unavailable }) };
  }

  private reportOnce(key: string, message: string): void {
    if (this.reported.get(key) === message) return;
    this.reported.set(key, message);
    this.options.report(message);
  }
}

/** The offer as the agent reads it, including the boundaries the dispatcher declared next to the prompt. */
function offeredPrompt(offer: TaskRecordData): string {
  const ownedPaths = textList(offer.metadata?.ownedPaths);
  const contextRefs = textList(offer.metadata?.contextRefs);
  return [
    offer.prompt,
    ...(ownedPaths.length > 0 ? [ `Only change these paths:\n${ownedPaths.map(entry => `- ${entry}`).join('\n')}` ] : []),
    ...(contextRefs.length > 0 ? [ `Related context:\n${contextRefs.map(entry => `- ${entry}`).join('\n')}` ] : []),
  ].join('\n\n');
}

/** What the owner reads in the task result about the changes of a copy. No local path is ever named. */
function describeSaved(outcome: FinalizeOutcome): string {
  if (outcome.status === 'unsaved') return `Changes were not saved: ${outcome.reason}.`;
  const lost = outcome.discarded ?? 0;
  const head = outcome.status === 'saved'
    ? `Changes saved to branch ${outcome.branch} (commit ${outcome.commit}) in the repository.` : 'The task left no changes to save.';
  return lost === 0 ? head
    : `${head}\n\n${lost} ${lost === 1 ? 'commit' : 'commits'} replaced or discarded by the task ${lost === 1 ? 'was' : 'were'} not saved to the branch; the work copy is kept on this device until its retention ends or its space is needed.`;
}

function workspaceUri(value: string | undefined): string | undefined {
  try {
    return value && normalizeVerifiedPodRoot(value);
  } catch {
    return undefined;
  }
}

/** Single RDF values are read back as one string, repeated ones as a list. */
function textList(value: unknown): string[] {
  return (Array.isArray(value) ? value : [ value ]).filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
}

function taskFragment(reference: string): string {
  return reference.slice(reference.lastIndexOf('#') + 1);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
