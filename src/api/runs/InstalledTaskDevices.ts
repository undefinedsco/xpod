import type { StoreContext } from '../chatkit/store';
import type { LocalTaskEventInput, StagedTaskEvent, TaskEventReference } from '../tasks/LocalTaskEventStore';
import type { TaskAgentBinding } from '../tasks/TaskAgentBinding';
import type { TaskServiceOptions } from '../tasks/TaskService';
import type { TaskListOptions, TaskRecordData } from '../tasks/store';
import type { DeviceTaskExecutors } from './AgentRuntimeTypes';
import type { EventLocalRunReference, ScheduledLocalRunReceipt } from './ScheduledLocalRun';
import type { ScheduledLocalRunTransport } from './LocalRunDelivery';
import type { RunProjectionScope } from './RunProjectionOutbox';

/**
 * The scheduling surface every installed executor implements.
 *
 * ACP and Pi are different installations of the same protocol: the API selects
 * exactly one by the persisted runner reference, and that provider must still
 * prove its own device, Pod, pairing and matching grant before admitting work.
 */
export interface InstalledTaskScheduleProvider {
  /** This installation's own verified catalogue entry for new assignments. */
  taskExecutors?(context: StoreContext): Promise<DeviceTaskExecutors | undefined>;
  bindTaskExecution: NonNullable<TaskServiceOptions['bindExecutionDevice']>;
  verifyTaskExecutionBinding?: NonNullable<TaskServiceOptions['bindExecutionDevice']>;
  managedTaskAgent?(context: StoreContext, deviceId: string): Promise<{
    context: StoreContext; binding: TaskAgentBinding;
  } | undefined>;
  managedTaskContext?(context: StoreContext, deviceId: string): Promise<StoreContext | undefined>;
  managedTaskContextFor?(scope: RunProjectionScope): Promise<StoreContext | undefined>;
  managedScheduleContexts?(): AsyncGenerator<StoreContext>;
  acceptsManagedTask?(task: TaskRecordData, context: StoreContext): boolean;
  managedTaskIds?(context: StoreContext): string[];
  resolveScheduledDevice?(task: TaskRecordData, context: StoreContext):
    Promise<{ deviceId: string; deliver: ScheduledLocalRunTransport } | undefined>;
  verifyTaskAssignment?(task: TaskRecordData, scope: RunProjectionScope, context?: StoreContext): Promise<boolean>;
  findScheduledReceipt?(requestId: string, scope: RunProjectionScope): Promise<ScheduledLocalRunReceipt | undefined>;
  loadScheduledTask?(taskId: string, scope: RunProjectionScope): Promise<TaskRecordData>;
  stageTaskEvent?(event: LocalTaskEventInput, context: StoreContext): Promise<{
    reference: TaskEventReference; confirmed: boolean;
  }>;
  readStagedEvent?(eventName: string, reference: TaskEventReference, context: StoreContext): Promise<StagedTaskEvent>;
  loadEventPayload?(reference: EventLocalRunReference, scope: RunProjectionScope): Record<string, unknown>;
}

interface ManagedTaskReader {
  listTasks(options: TaskListOptions, context: StoreContext, assignedIds?: readonly string[]): Promise<TaskRecordData[]>;
}

/**
 * Server-owned selection across this installation's Pi and ACP executors.
 *
 * The two providers share one device id but never one assignment: `pi:pi`
 * resolves only to Pi and `acp:*` only to ACP, so a caller cannot borrow the
 * other executor's authority. Catalogue and managed scheduling are merged only
 * after each provider independently resolves its exact owner/Pod/device scope
 * and current grant.
 */
export class InstalledTaskDevices {
  private readonly deviceId: string;
  private readonly supplied: Array<['acp' | 'pi', InstalledTaskScheduleProvider]>;
  private readonly acp?: InstalledTaskScheduleProvider;
  private readonly pi?: InstalledTaskScheduleProvider;

  public constructor(options: { deviceId: string; pi?: InstalledTaskScheduleProvider; acp?: InstalledTaskScheduleProvider }) {
    this.deviceId = options.deviceId;
    this.acp = options.acp;
    this.pi = options.pi;
    this.supplied = [];
    if (options.acp) this.supplied.push(['acp', options.acp]);
    if (options.pi) this.supplied.push(['pi', options.pi]);
  }

  /**
   * One catalogue for this installation: ACP's verified executors plus the Pi
   * workspace, each already admitted by its own provider.
   */
  public async taskExecutors(context: StoreContext): Promise<DeviceTaskExecutors | undefined> {
    const [pi, acp] = await Promise.all([
      this.pi?.taskExecutors?.(context), this.acp?.taskExecutors?.(context),
    ]);
    if (!pi) return acp;
    if (!acp) return pi;
    if (pi.deviceId !== acp.deviceId) throw new Error('Installed executors resolved different devices');
    return {
      ...acp,
      ...(pi.piWorkspace && { piWorkspace: pi.piWorkspace, continuesPi: true as const }),
      ...((pi.acceptsManagedSchedules || acp.acceptsManagedSchedules) && { acceptsManagedSchedules: true as const }),
    };
  }

  /** The single Task assignment gate: the runner reference picks one provider. */
  public bindTaskExecution: NonNullable<TaskServiceOptions['bindExecutionDevice']> = async (task, context) => {
    const provider = this.providerForRunner(task.runner);
    return provider ? provider.bindTaskExecution(task, context) : false;
  };

  public verifyTaskExecutionBinding: NonNullable<TaskServiceOptions['bindExecutionDevice']> = async (task, context) =>
    Boolean(await this.providerForRunner(task.runner)?.verifyTaskExecutionBinding?.(task, context));

  public async resolveDeviceTaskCreation(context: StoreContext, deviceId: string): Promise<{
    context: StoreContext; binding: TaskAgentBinding;
  } | undefined> {
    for (const provider of [this.acp, this.pi]) {
      const resolved = await provider?.managedTaskAgent?.(context, deviceId);
      if (resolved) return resolved;
    }
    return undefined;
  }

  public async managedTaskContext(context: StoreContext, deviceId: string): Promise<StoreContext | undefined> {
    for (const provider of [this.acp, this.pi]) {
      const resolved = await provider?.managedTaskContext?.(context, deviceId);
      if (resolved) return resolved;
    }
    return undefined;
  }

  public async managedTaskContextFor(scope: RunProjectionScope): Promise<StoreContext | undefined> {
    for (const provider of [this.acp, this.pi]) {
      const resolved = await provider?.managedTaskContextFor?.(scope);
      if (resolved) return resolved;
    }
    return undefined;
  }

  public async *managedScheduleContexts(): AsyncGenerator<StoreContext> {
    const seen = new Set<string>();
    for (const [, provider] of this.supplied) {
      if (!provider.managedScheduleContexts) continue;
      for await (const context of provider.managedScheduleContexts()) {
        const key = this.contextScopeKey(context);
        if (key) {
          // Both installations enrol the same owner/Pod/device scope; schedule it once.
          if (seen.has(key)) continue;
          seen.add(key);
        }
        yield context;
      }
    }
  }

  public acceptsManagedTask(task: TaskRecordData, context: StoreContext): boolean {
    return Boolean(this.acp?.acceptsManagedTask?.(task, context) || this.pi?.acceptsManagedTask?.(task, context));
  }

  /**
   * Read the managed Task set for one verified context.
   *
   * Only durable assignments on this installation are candidates: the union of
   * the ACP assignment index and the Pi Task rows, each checked by its own
   * provider. Legacy Tasks never enter this managed scheduler path.
   */
  public async managedTasks(store: ManagedTaskReader, options: TaskListOptions, context: StoreContext): Promise<TaskRecordData[]> {
    const assigned = [...new Set([
      ...(this.acp?.managedTaskIds?.(context) ?? []),
      ...(this.pi?.managedTaskIds?.(context) ?? []),
    ])].sort();
    if (assigned.length === 0) return [];
    const tasks = await store.listTasks(options, context, assigned);
    return tasks.filter(task => this.acceptsManagedTask(task, context));
  }

  public async resolveScheduledDevice(task: TaskRecordData, context: StoreContext):
    Promise<{ deviceId: string; deliver: ScheduledLocalRunTransport } | undefined> {
    const provider = this.providerForRunner(task.runner);
    return provider?.resolveScheduledDevice?.(task, context);
  }

  public async occurrenceClaimContext(task: TaskRecordData, scope: RunProjectionScope): Promise<StoreContext | undefined> {
    return this.providerForRunner(task.runner)?.managedTaskContextFor?.(scope);
  }

  public async verifyTaskAssignment(task: TaskRecordData, scope: RunProjectionScope, context: StoreContext): Promise<boolean> {
    const provider = this.providerForRunner(task.runner);
    return Boolean(await provider?.verifyTaskAssignment?.(task, scope, context));
  }

  /**
   * Read the exact Task definition for one scheduled occurrence.
   *
   * The receiving device re-leases its own task grant and reads through its own
   * admitted scope, so a pending occurrence can be delivered before the device
   * has enrolled a native writer.
   */
  public async loadScheduledTask(taskId: string, scope: RunProjectionScope): Promise<TaskRecordData> {
    let failure: unknown;
    for (const provider of [this.pi, this.acp]) {
      if (!provider?.loadScheduledTask) continue;
      try {
        return await provider.loadScheduledTask(taskId, scope);
      } catch (error) {
        failure ??= error;
      }
    }
    throw failure ?? new Error('Scheduled Task reader is unavailable');
  }

  public async findScheduledReceipt(requestId: string, scope: RunProjectionScope): Promise<ScheduledLocalRunReceipt | undefined> {
    let found: ScheduledLocalRunReceipt | undefined;
    for (const [, provider] of this.supplied) {
      const receipt = await provider.findScheduledReceipt?.(requestId, scope);
      if (!receipt) continue;
      if (found && (found.runId !== receipt.runId || found.attemptId !== receipt.attemptId)) {
        throw new Error('The scheduled Run has conflicting device receipts');
      }
      found = receipt;
    }
    return found;
  }

  /**
   * Stage one source occurrence on this device's durable event outbox.
   *
   * The first provider that can admit the scope records it; a second provider
   * may only agree on the same occurrence. An unadmitted provider is not a
   * conflict, because the event belongs to the installation, not to one runner.
   */
  public async stageTaskEvent(event: LocalTaskEventInput, context: StoreContext): Promise<{
    reference: TaskEventReference; confirmed: boolean;
  }> {
    let staged: { reference: TaskEventReference; confirmed: boolean } | undefined;
    let failure: unknown;
    for (const [, provider] of this.supplied) {
      if (!provider.stageTaskEvent) continue;
      let result: { reference: TaskEventReference; confirmed: boolean };
      try {
        result = await provider.stageTaskEvent(event, context);
      } catch (error) {
        // A provider that cannot admit this scope is not a conflict: the event
        // belongs to the installation, not to one runner.
        failure ??= error;
        continue;
      }
      if (staged && (staged.reference.id !== result.reference.id || staged.reference.at !== result.reference.at ||
          staged.reference.hasPayload !== result.reference.hasPayload ||
          staged.reference.sourceDeviceId !== result.reference.sourceDeviceId)) {
        throw new Error('Installed executors staged different task events');
      }
      staged ??= result;
      if (result.confirmed) staged.confirmed = true;
    }
    if (!staged) throw failure ?? new Error('No installed device accepts task events');
    return staged;
  }

  public async readStagedEvent(eventName: string, reference: TaskEventReference, context: StoreContext): Promise<StagedTaskEvent> {
    const reads: StagedTaskEvent[] = [];
    let failure: unknown;
    for (const [, provider] of this.supplied) {
      if (!provider.readStagedEvent) continue;
      try {
        reads.push(await provider.readStagedEvent(eventName, reference, context));
      } catch (error) {
        failure ??= error;
      }
    }
    if (reads.length === 0) throw failure ?? new Error('No installed device staged this task event');
    const combined: StagedTaskEvent = {
      confirmed: reads.every(read => read.confirmed),
      selectTasks: candidates => reads[0].selectTasks(candidates),
      confirm: () => {
        for (const read of reads) read.confirm();
        combined.confirmed = true;
      },
    };
    return combined;
  }

  public loadEventPayload(reference: EventLocalRunReference, scope: RunProjectionScope): Record<string, unknown> {
    let failure: unknown;
    for (const [, provider] of this.supplied) {
      if (!provider.loadEventPayload) continue;
      try {
        return provider.loadEventPayload(reference, scope);
      } catch (error) {
        failure ??= error;
      }
    }
    throw failure ?? new Error('No installed device staged this event payload');
  }

  private providerForRunner(runner: string): InstalledTaskScheduleProvider | undefined {
    const protocol = runner.trim().split(':')[0];
    if (protocol === 'pi') return this.pi;
    if (protocol === 'acp') return this.acp;
    return undefined;
  }

  private contextScopeKey(context: StoreContext): string | undefined {
    const auth = context.auth as { type?: string; webId?: string; authorizedPodUrl?: string } | undefined;
    if (auth?.type !== 'solid' || !auth.webId || !auth.authorizedPodUrl) return undefined;
    return JSON.stringify([auth.webId, auth.authorizedPodUrl, this.deviceId]);
  }
}
