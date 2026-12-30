import { createHash } from 'node:crypto';
import { AgentWorkerAnnouncement, resolveDefaultDeviceLabel } from './AgentWorkerAnnouncement';
import { cancelRun } from './RunCancellation';
import { loadApprovedNativeAcpReview, readNativeAcpReviewDocument, type NativeAcpReviewDocument } from './ApprovedNativeAcpReview';
import type { AgentProcessSupervisor } from './AgentProcessSupervisor';
import { parseRunnerReference } from './AgentRuntimeTypes';
import { readExecutorReply, type ReplyUnavailable } from './AgentWorkerReply';
import { createReviewedAcpInstallation, nativeAcpRuntimeRoot } from './createReviewedAcpInstallation';
import { InstalledAcpDevices, nativeAcpDeviceStorageRoot, type LocalAcpInstallation } from './InstalledAcpDevices';
import { LocalStorageLock, LocalStorageLockBusyError } from './PiDurableStorageLock';
import { extractAcpWorkerTaskPolicy } from './LocalAcpRunDevice';
import { PodDocumentChanges } from './PodDocumentChanges';
import type { RunProjectionScope } from './RunProjectionOutbox';
import { OwnerPodAccess, type TaskCredentialSource } from '../ai-gateway/pod/OwnerPodAccess';
import { normalizeVerifiedPodRoot, type PodBaseUrlResolver } from '../ai-gateway/pod/PodBaseUrlResolver';
import { SolidSessionFactory } from '../auth/SolidSessionFactory';
import { PodChatKitStore } from '../chatkit/pod-store';
import type { StoreContext } from '../chatkit/store';
import { TaskStatus } from '../tasks/schema';
import { generateTaskResourceId, hasEndedTaskStatus, taskExecutionDevice, type TaskRecordData } from '../tasks/store';
import { TaskAuthBindingService } from '../tasks/TaskAuthBinding';
import { TASK_CREDENTIAL_REF_PREFIX } from '../tasks/TaskCredentialStore';
import { TaskService } from '../tasks/TaskService';

/** The login's grant is not rotated in place: another login is another binding. */
export const AGENT_WORKER_GRANT_VERSION = 1;
/** How many times the executor's reply is read before the task is settled without it. */
export const REPLY_READ_ATTEMPTS = 3;
const EXECUTOR_RETRY_MS = 60_000;
/** Longer than one pass of the device restoring its scopes, so two reads never fall into the same pass. */
const REPLY_RETRY_MS = 20_000;

/** The owner's existing CLI login. Its secret is read again for every use and is never stored by the worker. */
export interface AgentWorkerLogin {
  issuer: string;
  webId: string;
  podIri: string;
  readCredential(): { clientId: string; clientSecret: string } | undefined;
}

export interface AgentWorkerOptions {
  /** Private directory holding the approval file and this worker's own state. */
  root: string;
  login: AgentWorkerLogin;
  report(message: string): void;
  supervisor?: Pick<AgentProcessSupervisor, 'launch'>;
  /** Pause before an executor that could not start is checked again. */
  executorRetryMs?: number;
  /** Least pause between two reads of a finished execution's reply. */
  replyRetryMs?: number;
}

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

export function agentWorkerCredentialRef(login: Pick<AgentWorkerLogin, 'issuer' | 'webId'>): string {
  return TASK_CREDENTIAL_REF_PREFIX + createHash('sha256').update(`${login.issuer}\0${login.webId}`).digest('hex').slice(0, 32);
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

  private constructor(private readonly options: AgentWorkerOptions, private readonly lock: LocalStorageLock) {
    const { login } = options;
    const podIri = normalizeVerifiedPodRoot(login.podIri);
    const credentialRef = agentWorkerCredentialRef(login);
    const lease = (webId: string) => {
      const credential = webId === login.webId ? login.readCredential() : undefined;
      return credential && { ...credential, credentialRef, version: AGENT_WORKER_GRANT_VERSION };
    };
    this.taskCredentials = {
      activeFor: async ownerWebId => lease(ownerWebId),
      forRef: async ({ credentialRef: requested, ownerWebId, version }) =>
        requested === credentialRef && (version === undefined || version === AGENT_WORKER_GRANT_VERSION) ? lease(ownerWebId) : undefined,
    };
    this.resolvePod = async (webId, requested) =>
      webId === login.webId && (requested === undefined || normalizeVerifiedPodRoot(requested) === podIri) ? podIri : undefined;
    const podAccess = new OwnerPodAccess({
      sessions: new SolidSessionFactory({ tokenEndpoint: new URL('.oidc/token', login.issuer).href, publicBaseUrl: login.issuer }),
      taskCredentials: this.taskCredentials,
    });
    this.store = new PodChatKitStore({ podAccess, podBaseUrlResolver: this.resolvePod });
    this.podFetch = () => podAccess.getPodFetch(login.webId, {
      podBaseUrl: podIri, taskCredential: { credentialRef, version: AGENT_WORKER_GRANT_VERSION },
    });
    this.taskChanges = new PodDocumentChanges({
      topic: new URL('.data/task/index.ttl', podIri).href, podFetch: this.podFetch,
    });
    this.bindings = new TaskAuthBindingService({
      repository: this.store, podBaseUrlResolver: this.resolvePod, taskCredentials: this.taskCredentials,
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
      return worker;
    } catch (error) {
      await worker.close();
      throw error;
    }
  }

  public async close(): Promise<void> {
    try {
      await this.taskChanges.close();
      await this.opened?.devices.close();
    } finally {
      await this.lock.release();
    }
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
  }

  private async openDevices(): Promise<void> {
    const { root, login } = this.options;
    const fingerprint = await this.reviewFingerprint();
    const review = fingerprint === undefined ? undefined : JSON.parse(fingerprint) as NativeAcpReviewDocument;
    const approved = review?.scopes.find(scope => scope.webId === login.webId &&
      normalizeVerifiedPodRoot(scope.podIri) === normalizeVerifiedPodRoot(login.podIri));
    if (!review || fingerprint === undefined || !approved?.workspaces.length) {
      throw new Error('No directory is approved for this login. Run: xpod worker allow <directory>');
    }
    const loaded = await loadApprovedNativeAcpReview({
      storageRoot: root, deviceId: review.deviceId, resolvePod: this.resolvePod, taskCredentials: this.taskCredentials,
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
        return [ { workspace, runner, ...(executor.model && { model: executor.model }) } ];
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
      const { notes, unavailable } = await this.describeResult(executionId, status, opened, context);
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
    const model = offer.metadata?.model;
    const approvedModel = opened.review.executors.find(({ id }) => target.runner === `acp:${id}`)?.model;
    if (typeof model === 'string' && model !== approvedModel) {
      return `Model ${model} is not approved on this device${approvedModel ? `; it runs ${approvedModel}` : ''}`;
    }
    return target;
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
