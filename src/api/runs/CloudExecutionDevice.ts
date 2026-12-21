import type { StoreContext } from '../chatkit/store';
import type { TaskCredentialSource } from '../ai-gateway/pod/OwnerPodAccess';
import { DEFAULT_TASK_AGENT, type TaskAgentBinding } from '../tasks/TaskAgentBinding';
import { taskExecutionDevice, type TaskRecordData } from '../tasks/store';
import type { DeviceTaskExecutors } from './AgentRuntimeTypes';
import type { CloudExecutionAdmission, CloudExecutionDecision, CloudExecutionScope } from './CloudExecutionAdmission';
import type { InstalledTaskScheduleProvider } from './InstalledTaskDevices';

/**
 * Stable id of the deployment's hosted execution device.
 *
 * Consumers never branch on it: the catalogue declares `hosting: 'cloud'` and
 * that declaration is what UI, CLI and scheduling read.
 */
export const CLOUD_EXECUTION_DEVICE_ID = 'xpod-cloud';

const PI_RUNNER = DEFAULT_TASK_AGENT.runner;

type BindingInput = Pick<TaskRecordData, 'id' | 'workspace' | 'runner' | 'authBinding'> & { deviceId: string };

/**
 * The hosted execution location, as one more installed Task device.
 *
 * It implements the same provider surface as an installation the user runs,
 * so creation, binding, catalogue and scheduling go through the existing
 * `InstalledTaskDevices` selection. Every entry point asks the one
 * {@link CloudExecutionAdmission}; nothing else (ChatKit, TaskHandler) adds its
 * own eligibility check. Work admitted here executes in this deployment's
 * sandboxed Pi runtime and keeps its session content in the owner's Pod.
 */
export class CloudExecutionDevice implements InstalledTaskScheduleProvider {
  public readonly deviceId: string;
  private readonly admission: CloudExecutionAdmission;
  private readonly taskCredentials?: Pick<TaskCredentialSource, 'activeFor'>;

  public constructor(options: {
    admission: CloudExecutionAdmission;
    taskCredentials?: Pick<TaskCredentialSource, 'activeFor'>;
    deviceId?: string;
  }) {
    this.deviceId = options.deviceId ?? CLOUD_EXECUTION_DEVICE_ID;
    this.admission = options.admission;
    this.taskCredentials = options.taskCredentials;
  }

  /**
   * Always listed for a signed-in owner, so a non-enrolled account sees the
   * device and why it cannot be used. Only an admitted scope advertises its Pod
   * as the Pi workspace and accepts managed schedules.
   */
  public async taskExecutors(context: StoreContext): Promise<DeviceTaskExecutors | undefined> {
    const auth = context.auth as { type?: string } | undefined;
    if (auth?.type !== 'solid') return undefined;
    const decision = await this.decide(context);
    const base = { deviceId: this.deviceId, hosting: 'cloud' as const, executors: [] };
    return decision.admitted
      ? { ...base, piWorkspace: decision.scope.podUrl, acceptsManagedSchedules: true }
      : { ...base, unavailable: { code: decision.reason } };
  }

  public bindTaskExecution = async (input: BindingInput, context: StoreContext): Promise<boolean> =>
    Boolean(await this.admitBinding(input, context));

  public verifyTaskExecutionBinding = async (input: BindingInput, context: StoreContext): Promise<boolean> =>
    Boolean(await this.admitBinding(input, context));

  /**
   * The task-layer grant the owner already made for this deployment; the
   * caller's own request credential is never reused as the Task's authority.
   */
  public async managedTaskAgent(context: StoreContext, deviceId: string): Promise<{
    context: StoreContext; binding: TaskAgentBinding;
  } | undefined> {
    if (deviceId !== this.deviceId || !this.taskCredentials) return undefined;
    const decision = await this.decide(context);
    if (!decision.admitted) return undefined;
    const grant = await this.taskCredentials.activeFor(decision.scope.webId);
    if (!grant) return undefined;
    return { context, binding: { assignedTo: DEFAULT_TASK_AGENT.iri, authBinding: {
      id: grant.credentialRef, kind: 'solid-client-credentials', webId: decision.scope.webId,
      clientId: grant.clientId, status: 'active', createdAt: Math.floor(Date.now() / 1000),
    } } };
  }

  public acceptsManagedTask(task: TaskRecordData): boolean {
    return taskExecutionDevice(task) === this.deviceId && task.runner === PI_RUNNER;
  }

  /** A new Agent session the owner explicitly placed on this device. */
  public async admitsHostedSession(deviceId: string, context: StoreContext): Promise<boolean> {
    if (deviceId !== this.deviceId) return false;
    return (await this.decide(context)).admitted;
  }

  /** One occurrence of a Task assigned here, re-admitted at the moment it runs. */
  public async admitsScheduledTask(task: TaskRecordData, context: StoreContext): Promise<boolean> {
    if (!this.acceptsManagedTask(task) || task.authBinding?.status !== 'active') return false;
    const decision = await this.decide(context);
    return decision.admitted && task.authBinding.webId === decision.scope.webId &&
      insidePod(task.workspace, decision.scope);
  }

  private async admitBinding(input: BindingInput, context: StoreContext): Promise<CloudExecutionScope | undefined> {
    if (input.deviceId !== this.deviceId || input.runner !== PI_RUNNER) return undefined;
    const decision = await this.decide(context);
    if (!decision.admitted || !insidePod(input.workspace, decision.scope)) return undefined;
    if (input.authBinding && input.authBinding.webId !== decision.scope.webId) return undefined;
    return decision.scope;
  }

  private async decide(context: StoreContext): Promise<CloudExecutionDecision> {
    try {
      return await this.admission.decide(context);
    } catch {
      // An unreadable entitlement or usage record is not an admission.
      return { admitted: false, reason: 'probe-inconclusive' };
    }
  }
}

/** A hosted Run only ever works inside the owner's selected Pod, never a host path. */
function insidePod(workspace: string, scope: CloudExecutionScope): boolean {
  if (!URL.canParse(workspace)) return false;
  const pod = scope.podUrl.endsWith('/') ? scope.podUrl : `${scope.podUrl}/`;
  const url = new URL(workspace);
  return (url.protocol === 'https:' || url.protocol === 'http:') && `${url.href}/`.startsWith(pod) && !url.username && !url.password;
}
