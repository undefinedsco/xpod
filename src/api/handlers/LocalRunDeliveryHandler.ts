import type { ServerResponse } from 'node:http';
import { isExecutionHostRequest } from '../../runtime/GatewayAdminProxyAuth';
import type { InstalledAcpDevices } from '../runs/InstalledAcpDevices';
import { acpHistoryToolStatuses } from '../runs/AcpSessionHistoryReplay';
import type { ApiServer } from '../ApiServer';
import type { AuthenticatedRequest } from '../middleware/AuthMiddleware';
import type { SolidAuthContext } from '../auth/AuthContext';
import { normalizeVerifiedPodRoot, resolveOwnerPodBaseUrl, type PodBaseUrlResolver } from '../ai-gateway/pod/PodBaseUrlResolver';
import { requireCanonicalWebId } from '../ai-gateway/auth/InvocationTokenCodec';
import {
  WORKER_MESSAGE_CAPABILITY_HEADER, WORKER_MESSAGE_OWNER_HEADER, workerMessageCapabilityDigest,
} from '../runs/WorkerMessageCapability';
import { readBoundedJsonBody } from '../http/readBoundedJsonBody';
import type { LocalPiRunDevice } from '../runs/LocalPiRunDevice';
import { isAgentRuntimeFailureReason, parseRunnerReference, type AcpRunnerType } from '../runs/AgentRuntimeTypes';
import { parseLocalWorkerMessageRequest } from '../runs/LocalWorkerMessageAdmission';
import { LOCAL_WORKER_MESSAGE_PATH, type LocalWorkerMessageRequest } from '../runs/LocalWorkerMessageTransport';
import type { LocalWorkerMessageReceipt } from '../runs/PiDurableHarnessHost';
import { LOCAL_RUN_CONTINUATION_CHECK_PATH, LOCAL_RUN_DELIVERY_PATH } from '../runs/LocalRunDelivery';
import { isDispatchInExecutionPod, parsePendingLocalRun, validateLocalRunDispatch, type LocalRunDispatch, type LocalRunDispatchReceipt,
  type PendingLocalRunDispatch } from '../runs/LocalRunDispatchStore';
import { assertCanonicalRunId, runExecutionScopeKey, type RunProjectionScope } from '../runs/RunProjectionOutbox';
import { acceptScheduledLocalRun, scheduledLocalRunIdentity, type EventLocalRunReference, type RecurringLocalRunReference, type ScheduledLocalRunReference, type ScheduledLocalRunReceipt } from '../runs/ScheduledLocalRun';
import { taskExecutionDevice, type TaskRecordData } from '../tasks/store';
import { sendPodAccessFailure } from './PodAccessFailureResponse';

export interface LocalRunDeliveryHandlerOptions {
  podBaseUrlResolver: PodBaseUrlResolver;
  /** An exact reviewed remote Pod binding is scoped to native one-off Runs. */
  resolveNativeAcpPod?: PodBaseUrlResolver;
  /** Resolve an active local writer for this verified owner and Pod. */
  resolveDevice(scope: RunProjectionScope, firstUse: boolean): Promise<Pick<LocalPiRunDevice, 'accept'> | undefined>;
  receiveWorkerMessage?(message: LocalWorkerMessageRequest, scope: RunProjectionScope, capabilityDigest?: string):
    Promise<LocalWorkerMessageReceipt | undefined>;
  /** Native ACP must resolve to its own enrolled local writer. */
  resolveAcpDevice?(scope: RunProjectionScope, executor: AcpRunnerType): Promise<{
    accept(request: LocalRunDispatch, authority: RunProjectionScope): LocalRunDispatchReceipt | Promise<LocalRunDispatchReceipt>;
  } | undefined>;
  checkAcpContinuation?(input: PendingLocalRunDispatch, scope: RunProjectionScope): Promise<void>;
  /** Bodyless Pi predecessor preflight for an already enrolled device scope. */
  checkPiContinuation?(input: PendingLocalRunDispatch, scope: RunProjectionScope): Promise<void>;
  readAcpHistory?: InstalledAcpDevices['readSessionHistory'];
  /** Private detail of an open approval request, kept only on this execution device. */
  readApprovalDetail?: InstalledAcpDevices['readApprovalDetail'];
  gatewayProxySecret?: string;
  /** Look up the existing occurrence across the enrolled executors without opening a new enrollment. */
  findScheduledReceipt?(requestId: string, scope: RunProjectionScope): Promise<ScheduledLocalRunReceipt | undefined>;
  /** Read the task through the verified owner context on this device. */
  loadScheduledTask?(taskId: string, scope: RunProjectionScope, auth: SolidAuthContext): Promise<TaskRecordData>;
  claimScheduledOccurrence?(reference: RecurringLocalRunReference, task: TaskRecordData, scope: RunProjectionScope, auth: SolidAuthContext): Promise<boolean>;
  verifyAssignedTask?(task: TaskRecordData, scope: RunProjectionScope, auth: SolidAuthContext): Promise<boolean>;
  loadEventPayload?(reference: EventLocalRunReference, scope: RunProjectionScope, auth: SolidAuthContext):
    Promise<Record<string, unknown>>;
}

class ExecutionDeviceUnavailable extends Error {}

const toolKinds = new Set(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other']);

export function registerLocalRunDeliveryRoute(server: ApiServer, options: LocalRunDeliveryHandlerOptions): void {
  const receiveWorkerMessage = options.receiveWorkerMessage;
  if (receiveWorkerMessage) server.post(LOCAL_WORKER_MESSAGE_PATH, async (request, response) => {
    const auth = request.auth;
    const owner = auth?.type === 'solid' && !auth.viaGatewayApiKey && !auth.internalInvocation &&
      auth.requestedPodUrl ? auth : undefined;
    const capabilityDigest = auth === undefined
      ? workerMessageCapabilityDigest(request.headers[WORKER_MESSAGE_CAPABILITY_HEADER]) : undefined;
    const capabilityOwner = request.headers[WORKER_MESSAGE_OWNER_HEADER];
    const capabilityPod = request.headers['x-xpod-pod-url'];
    if (!owner && (!capabilityDigest || typeof capabilityOwner !== 'string' || capabilityOwner.length > 2048 ||
        typeof capabilityPod !== 'string' || capabilityPod.length > 2048)) {
      send(response, 403, { error: 'Select the Pod with a Solid session or authorized Worker message capability' });
      return;
    }
    const body = await readBoundedJsonBody(request, { limitBytes: 48 * 1024 });
    if (!body.ok) {
      send(response, body.status, { error: body.error });
      return;
    }
    let input: LocalWorkerMessageRequest;
    try {
      input = parseLocalWorkerMessageRequest(body.value);
    } catch {
      send(response, 400, { error: 'Invalid Worker message' });
      return;
    }
    try {
      const { runId, targetDeviceId, attemptId, messageId } = input;
      // Without a Solid session these are identifiers only. The device checks
      // its existing enrollment and the exact admitted capability in the Pod.
      const webId = owner ? owner.webId : requireCanonicalWebId(capabilityOwner as string);
      const podIri = owner ? await resolveOwnerPodBaseUrl(webId, options.podBaseUrlResolver, owner)
        : normalizeVerifiedPodRoot(capabilityPod as string);
      const scope = { webId, podIri, deviceId: targetDeviceId };
      const receipt = owner ? await receiveWorkerMessage(input, scope)
        : await receiveWorkerMessage(input, scope, capabilityDigest);
      if (!receipt) {
        send(response, 404, { error: 'Worker message unavailable' });
        return;
      }
      send(response, 200, { runId, targetDeviceId, attemptId, messageId, receipt });
    } catch (error) {
      if (!sendPodAccessFailure(response, error)) {
        send(response, 404, { error: 'Worker message unavailable' });
      }
    }
  }, { optionalAuth: true });
  const admissions = new Map<string, Promise<ScheduledLocalRunReceipt>>();
  /**
   * Device-private reads: only the owner's own Solid session, on the execution
   * host itself, never through a Gateway API key or an internal invocation.
   */
  const localOwner = (request: AuthenticatedRequest, response: ServerResponse) => {
    response.setHeader('Cache-Control', 'no-store');
    const auth = request.auth;
    if (!isExecutionHostRequest(request, options.gatewayProxySecret) || auth?.type !== 'solid' ||
        auth.viaGatewayApiKey || auth.internalInvocation || !auth.requestedPodUrl) {
      send(response, 403, { error: 'Select the Pod with a local Solid session' });
      return undefined;
    }
    return auth;
  };
  const readHistory = options.readAcpHistory;
  if (readHistory) server.get('/v1/runs/:runId/native-history', async (request, response, params) => {
    const auth = localOwner(request, response);
    if (!auth) return;
    const controller = new AbortController();
    const abort = () => controller.abort();
    response.once('close', abort);
    try {
      const runId = decodeURIComponent(params.runId);
      assertCanonicalRunId(runId);
      const podIri = await resolveOwnerPodBaseUrl(auth.webId, options.resolveNativeAcpPod ?? options.podBaseUrlResolver, auth);
      const history = await readHistory(runId, { webId: auth.webId, podIri }, controller.signal);
      if (controller.signal.aborted || response.destroyed) return;
      const items = history.status === 'complete' || history.status === 'truncated'
        ? history.items.map(item => item.kind === 'tool'
          ? { kind: 'tool',
            ...(item.toolKind && toolKinds.has(item.toolKind) && { toolKind: item.toolKind }),
            ...(item.status && acpHistoryToolStatuses.has(item.status) && { status: item.status }) }
          : { kind: item.kind, text: item.text })
        : [];
      send(response, 200, {
        status: history.status, items,
        // Only the closed, typed cause may cross this boundary. It is already
        // bound to this exact accepted failed attempt by the device (which also
        // revalidated scope and grant); arbitrary history.reason stays internal.
        ...(isAgentRuntimeFailureReason(history.failureReason) && { failureReason: history.failureReason }),
      });
    } catch (error) {
      if (controller.signal.aborted || response.destroyed || sendPodAccessFailure(response, error)) return;
      send(response, 404, { status: 'unavailable', items: [] });
    } finally {
      response.off('close', abort);
    }
  });
  const readApprovalDetail = options.readApprovalDetail;
  if (readApprovalDetail) server.get('/v1/runs/:runId/approvals/:approvalId/detail', async (request, response, params) => {
    const auth = localOwner(request, response);
    if (!auth) return;
    const controller = new AbortController();
    const abort = () => controller.abort();
    response.once('close', abort);
    try {
      const runId = decodeURIComponent(params.runId);
      assertCanonicalRunId(runId);
      const approvalId = decodeURIComponent(params.approvalId);
      if (!/^[0-9a-f]{64}$/u.test(approvalId)) throw new Error('Invalid approval');
      const podIri = await resolveOwnerPodBaseUrl(auth.webId, options.resolveNativeAcpPod ?? options.podBaseUrlResolver, auth);
      const detail = await readApprovalDetail(runId, approvalId, { webId: auth.webId, podIri }, controller.signal);
      if (controller.signal.aborted || response.destroyed) return;
      if (!detail) throw new Error('No open approval detail');
      send(response, 200, { detail });
    } catch (error) {
      if (controller.signal.aborted || response.destroyed || sendPodAccessFailure(response, error)) return;
      send(response, 404, { error: 'Approval detail unavailable' });
    } finally {
      response.off('close', abort);
    }
  });
  const checkAcpContinuation = options.checkAcpContinuation;
  const checkPiContinuation = options.checkPiContinuation;
  if (checkAcpContinuation || checkPiContinuation) server.post(LOCAL_RUN_CONTINUATION_CHECK_PATH, async (request, response) => {
    const auth = request.auth;
    if (auth?.type !== 'solid' || auth.viaGatewayApiKey || auth.internalInvocation || !auth.requestedPodUrl) {
      send(response, 403, { error: 'Select the Pod with a Solid session' });
      return;
    }
    const body = await readBoundedJsonBody(request, { limitBytes: 16 * 1024 });
    if (!body.ok) {
      send(response, body.status, { error: body.error });
      return;
    }
    try {
      const input = parsePendingLocalRun(body.value);
      const runner = parseRunnerReference(input.projection.runner);
      if (!input.projection.continueFrom || !runner) throw new Error('Invalid continuation');
      const pi = runner.protocol === 'pi';
      if (pi ? !checkPiContinuation : runner.protocol !== 'acp' || !checkAcpContinuation) {
        throw new Error('Invalid continuation');
      }
      const owner = pi ? options.podBaseUrlResolver : options.resolveNativeAcpPod ?? options.podBaseUrlResolver;
      const podIri = await resolveOwnerPodBaseUrl(auth.webId, owner, auth);
      if (!isDispatchInExecutionPod(input, podIri)) throw new Error('Continuation belongs to another Pod');
      const scope = { webId: auth.webId, podIri, deviceId: input.targetDeviceId };
      if (pi) await checkPiContinuation!(input, scope);
      else await checkAcpContinuation!(input, scope);
      response.writeHead(204, { 'Cache-Control': 'no-store' }).end();
    } catch (error) {
      if (sendPodAccessFailure(response, error)) return;
      send(response, 404, { error: 'No matching native continuation on this device' });
    }
  });
  const accept = async (dispatch: LocalRunDispatch, scope: RunProjectionScope): Promise<LocalRunDispatchReceipt> => {
    const projection = validateLocalRunDispatch(dispatch);
    const runner = parseRunnerReference(projection.runner);
    if (!runner) throw new Error('Invalid Run executor');
    const device = runner.protocol === 'acp' && runner.type !== 'pi'
      ? await options.resolveAcpDevice?.(scope, runner.type)
      : await options.resolveDevice(scope, !projection.continueFrom);
    if (!device) throw new ExecutionDeviceUnavailable('Execution device is unavailable');
    return device.accept(dispatch, scope);
  };
  server.post(LOCAL_RUN_DELIVERY_PATH, async (request, response) => {
    const auth = request.auth;
    if (auth?.type !== 'solid') {
      send(response, 401, { error: 'Authentication required' });
      return;
    }
    if (auth.viaGatewayApiKey || auth.internalInvocation) {
      send(response, 403, { error: 'Execution device access is required' });
      return;
    }
    const body = await readBoundedJsonBody(request, { limitBytes: 64 * 1024 });
    if (!body.ok) {
      send(response, body.status, { error: body.error });
      return;
    }
    if (!body.value || typeof body.value !== 'object' || !('targetDeviceId' in body.value) ||
        typeof body.value.targetDeviceId !== 'string') {
      send(response, 400, { error: 'Invalid Run dispatch' });
      return;
    }
    try {
      const scheduled = 'kind' in body.value && body.value.kind === 'scheduled-task';
      const dispatch = body.value as LocalRunDispatch;
      const runner = scheduled ? undefined : parseRunnerReference(dispatch.projection?.runner);
      const isNativeAcp = runner?.protocol === 'acp' && runner.type !== 'pi';
      const resolver = isNativeAcp ? options.resolveNativeAcpPod ?? options.podBaseUrlResolver : options.podBaseUrlResolver;
      const podIri = await resolveOwnerPodBaseUrl(auth.webId, resolver, auth);
      const scope = { webId: auth.webId, podIri, deviceId: body.value.targetDeviceId };
      if (!scheduled && !isDispatchInExecutionPod(dispatch, podIri)) {
        send(response, 400, { error: 'Run dispatch resources must belong to the selected Pod' });
        return;
      }
      if (!scheduled) {
        if (!runner) {
          send(response, 400, { error: 'Invalid Run executor' });
          return;
        }
        if (dispatch.projection.task && options.verifyAssignedTask && options.loadScheduledTask) {
          const task = await options.loadScheduledTask(dispatch.projection.task, scope, auth);
          if (taskExecutionDevice(task) !== undefined) throw new Error('Assigned tasks require an occurrence reference');
        }
        send(response, 200, await accept(dispatch, scope));
        return;
      }
      const { loadScheduledTask, loadEventPayload, findScheduledReceipt } = options;
      if (!findScheduledReceipt || !loadScheduledTask) {
        throw new ExecutionDeviceUnavailable('Scheduled execution device is unavailable');
      }
      const reference = body.value as ScheduledLocalRunReference;
      const { requestId } = scheduledLocalRunIdentity(reference);
      const key = JSON.stringify([runExecutionScopeKey(scope), requestId]);
      // Serialize one occurrence even if the task changes executor while a previous delivery is committing.
      const previous = admissions.get(key);
      const admitted = Promise.resolve(previous).catch(() => undefined).then(() => acceptScheduledLocalRun({
        reference, scope, accept, receipt: findScheduledReceipt, requireOccurrenceClaim: true,
        claimOccurrence: options.claimScheduledOccurrence ? (recurring, task) => options.claimScheduledOccurrence!(recurring, task, scope, auth) : undefined,
        loadTask: async taskId => {
          const task = await loadScheduledTask(taskId, scope, auth);
          if (taskExecutionDevice(task) !== undefined && !await options.verifyAssignedTask?.(task, scope, auth)) {
            throw new Error('Task execution device or credential is unavailable');
          }
          return task;
        },
        loadEventPayload: loadEventPayload ? event => loadEventPayload(event, scope, auth) : undefined,
      }));
      admissions.set(key, admitted);
      try {
        send(response, 200, await admitted);
      } finally {
        if (admissions.get(key) === admitted) admissions.delete(key);
      }
    } catch (error) {
      if (error instanceof ExecutionDeviceUnavailable) {
        send(response, 503, { error: error.message });
        return;
      }
      if (sendPodAccessFailure(response, error)) return;
      send(response, 409, { error: 'Execution device did not accept this Run' });
    }
  });
}

function send(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}
