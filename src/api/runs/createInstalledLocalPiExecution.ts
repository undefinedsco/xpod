import { installationStorageRoot } from '../../runtime/installation-storage-root';
import type { AuthContext, SolidAuthContext } from '../auth/AuthContext';
import { isSolidAuth } from '../auth/AuthContext';
import type { PodBaseUrlResolver } from '../ai-gateway/pod/PodBaseUrlResolver';
import { normalizeVerifiedPodRoot, resolveOwnerPodBaseUrl } from '../ai-gateway/pod/PodBaseUrlResolver';
import type { StoreContext } from '../chatkit/store';
import {
  createLocalPiChatStart, createLocalPiChatTurn, createLocalPiThreadHistory,
} from '../chatkit/LocalPiThreadHistory';
import { getThreadIdFromRef, isBaseRelativeThreadResourceId, type ThreadRef } from '../chatkit/types';
import type { ApiContainerConfig } from '../container/types';
import { InstalledPiDevices } from './InstalledPiDevices';
import type { ToolRecoveryDecision } from './PiDurableToolRecovery';
import { resolveDataResource } from './store';

export function createInstalledLocalPiExecution(
  options: ConstructorParameters<typeof InstalledPiDevices>[0],
): NonNullable<ApiContainerConfig['localRunExecution']> {
  const devices = new InstalledPiDevices(options);
  const { deviceId, resolvePod, recoveryPod, pod } = options;
  /**
   * Reading an existing conversation is recovery of work this installation already
   * committed, so it may keep working through a brief Cloud outage. Following up in
   * it is a new Run and therefore uses fresh admission; neither path enrolls.
   */
  const resolveThread = async (thread: ThreadRef, context: StoreContext, mode: 'admission' | 'recovery') => {
    const auth = executionAuth(context);
    if (!auth || !devices.knowsOwner(auth.webId)) return undefined;
    const scope = await selectedScope(auth, deviceId, mode === 'recovery' ? recoveryPod ?? resolvePod : resolvePod);
    const relative = getThreadIdFromRef(thread);
    if (!isBaseRelativeThreadResourceId(relative)) return undefined;
    const threadIri = resolveDataResource(scope.podIri, relative);
    if (thread.thread_id !== relative && thread.thread_id !== threadIri) return undefined;
    const opened = mode === 'recovery' ? await devices.resolveRecovery(scope) : await devices.resolve(scope);
    return opened && { device: opened.device, scope, threadIri };
  };
  return {
    start: (reconcilePairings, replayTaskEvent) => devices.start(reconcilePairings, replayTaskEvent),
    approvesRemotePairing: (scope, signal) => devices.approvesRemotePairing(scope, signal),
    close: () => devices.close(),
    // Schedule selection, assignment proof and the managed Task reader stay on
    // this installation's own enrolled scope and exact task grant.
    schedule: devices,
    async taskWorkspace(context) {
      const auth = executionAuth(context);
      if (!auth) return undefined;
      const scope = await selectedScope(auth, deviceId, resolvePod).catch(() => undefined);
      return scope && await devices.hasTaskWorkspace(scope) ? { deviceId, piWorkspace: scope.podIri, continuesPi: true } : undefined;
    },
    /**
     * Open the writable entry for one accepted `pi:pi` Run of an already enrolled local scope.
     *
     * The browser only proves the interactive owner and selects the Pod; neither is a credential
     * for this read. The scope must already be enrolled for the exact WebID, selected Pod and this
     * installation's device, and the Run is read with that binding's own authorized task-layer Pod
     * context. Only an exact accepted Run of this device reaches the writer; nothing is enrolled
     * and no caller-supplied device, task or native identity is accepted.
     *
     * The committed Pod projection and this device's own accepted receipt must name the same
     * execution attempt. A Run replaced on the same device is therefore unavailable here, so an
     * older parked task can never be signalled through it.
     */
    async toolRecovery({ runId, webId, podIri }) {
      const scope = { webId, podIri, deviceId };
      const opened = await devices.openEnrolled(scope).catch(() => undefined);
      if (!opened) return undefined;
      const binding = opened.opened.device.toolRecoveryBinding(runId, scope);
      if (!binding) return undefined;
      const run = await pod.loadCommittedRun(runId, opened.context).catch(() => undefined);
      if (!run || run.id !== runId || run.runner !== 'pi:pi' || run.deliveryState !== 'accepted' ||
          run.executionDeviceId !== deviceId || run.executionAttemptId !== binding.attemptId) {
        return undefined;
      }
      return {
        run: { id: run.id, runner: run.runner, deliveryState: run.deliveryState, executionDeviceId: run.executionDeviceId },
        list: (signal?: AbortSignal) => opened.opened.device.pendingToolRecoveries(runId, scope, signal),
        decide: (reference: string, decision: ToolRecoveryDecision) =>
          opened.opened.device.decideToolRecovery(runId, scope, reference, decision),
      };
    },
    async notifyCancellation(context) {
      const auth = executionAuth(context);
      if (!auth || !devices.knowsOwner(auth.webId)) return;
      // Cancelling already accepted work is recovery, never new admission.
      const scope = await selectedScope(auth, deviceId, recoveryPod ?? resolvePod);
      const opened = await devices.resolveRecovery(scope);
      await opened?.device.reconcileCancellations();
    },
    receiver: {
      podBaseUrlResolver: resolvePod,
      // The receiver authorizes first use only for a validated new Run.
      // A follow-up must find the existing enrollment using offline admission.
      resolveDevice: async (scope, firstUse) => (await devices.resolve(scope, firstUse, firstUse))?.device,
      async receiveWorkerMessage(input, scope, capabilityDigest) {
        if (scope.deviceId !== deviceId) return undefined;
        const opened = await devices.openEnrolled(scope);
        if (!opened) return undefined;
        const run = await pod.loadCommittedRun(input.runId, opened.context);
        if (run.id !== input.runId || !run.task || run.deliveryState !== 'accepted' ||
            run.executionDeviceId !== deviceId || !run.executionAttemptId) {
          return undefined;
        }
        const admission = await pod.applySuperAgentControl({
          taskId: input.parentTaskId,
          threadId: input.parentThreadId,
          operation: {
            type: 'verify', action: 'message', actionId: input.actionId, digest: input.digest,
            ...(capabilityDigest ? { capabilityDigest, messageAccess: input.operation } : {}),
          },
        }, opened.context);
        if (admission.status !== 'verified') return undefined;
        const device = opened.opened.device;
        // Earlier installed Pi modules may still run their own Tasks, but
        // cannot acknowledge a message through this new protocol.
        if (typeof device.acceptWorkerMessage !== 'function' || typeof device.readWorkerMessageReceipt !== 'function') {
          return undefined;
        }
        const receipt = await (input.operation === 'send'
          ? device.acceptWorkerMessage(input, scope)
          : device.readWorkerMessageReceipt(input, scope));
        if (receipt.status !== 'missing') {
          await pod.applySuperAgentControl({
            taskId: input.parentTaskId, threadId: input.parentThreadId,
            operation: { type: 'record-message-status', actionId: input.actionId, digest: input.digest, status: receipt.status },
          }, opened.context);
        }
        return receipt;
      },
      findScheduledReceipt: (requestId, scope) => devices.findReceipt(scope, requestId),
      // A Pi continuation discovered through its Pod link must prove the original
      // device still owns the exact settled predecessor before any private input
      // is sent. This check never enrolls the device or opens its writer.
      checkPiContinuation: (input, scope) => devices.checkContinuation(input, scope),
    },
    chatHistory: createLocalPiThreadHistory((thread, context) => resolveThread(thread, context, 'recovery')),
    chatTurn: createLocalPiChatTurn((thread, context) => resolveThread(thread, context, 'admission')),
    chatStart: createLocalPiChatStart(async (workspace, context, requestedDeviceId, allowVerifiedDefaultDevice) => {
      if (requestedDeviceId !== undefined && requestedDeviceId !== deviceId) return undefined;
      const auth = executionAuth(context);
      if (!auth) return undefined;
      const scope = await selectedScope(auth, deviceId, resolvePod);
      if (requestedDeviceId === undefined) {
        if (!allowVerifiedDefaultDevice || !await devices.hasTaskWorkspace(scope)) return undefined;
      }
      const selectedWorkspace = normalizeVerifiedPodRoot(workspace ?? scope.podIri);
      if (!selectedWorkspace.startsWith(scope.podIri)) throw new Error('Workspace must belong to the selected execution Pod');
      return {
        scope, workspace: selectedWorkspace, runner: 'pi:pi',
        // ChatKit calls this only after validating the first turn.
        open: async () => (await devices.resolve(scope, true, true))?.device,
      };
    }),
  };
}

function executionAuth(context: StoreContext): SolidAuthContext | undefined {
  const auth = context.auth as AuthContext | undefined;
  return auth && isSolidAuth(auth) && !auth.viaGatewayApiKey && !auth.internalInvocation ? auth : undefined;
}

async function selectedScope(auth: SolidAuthContext, deviceId: string, resolvePod: PodBaseUrlResolver) {
  return {
    webId: auth.webId,
    podIri: await resolveOwnerPodBaseUrl(auth.webId, resolvePod, auth),
    deviceId,
  };
}

/** Derive a private runtime path from installation state, outside the Solid file tree. */
export function localPiStorageRoot(databaseUrl: string, servedRoot: string): string | undefined {
  return installationStorageRoot(databaseUrl, servedRoot, 'pi-runs');
}
