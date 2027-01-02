import type { ServerResponse } from 'node:http';
import { getLoggerFor } from 'global-logger-factory';
import type { ApiServer } from '../ApiServer';
import { getAccountId, getWebId } from '../auth/AuthContext';
import { cancelRun } from '../runs/RunCancellation';
import type { RunLiveStepBuffer } from '../runs/RunLiveStepBuffer';
import { normalizeVerifiedPodRoot } from '../ai-gateway/pod/PodBaseUrlResolver';
import { readBoundedJsonBody } from '../http/readBoundedJsonBody';
import { parseRunnerReference } from '../runs/AgentRuntimeTypes';
import { PENDING_RUN_PROJECTION_PATH } from '../runs/LocalRunDelivery';
import { isDispatchInExecutionPod, parsePendingLocalRun, type PendingLocalRunDispatch } from '../runs/LocalRunDispatchStore';
import { assertCanonicalRunId, type RunProjectionScope } from '../runs/RunProjectionOutbox';
import {
  parseManualLocalRunReference, projectPendingManualLocalRun, type ManualLocalRunReference,
} from '../runs/ScheduledLocalRun';
import { podAccessFailureResponse, sendPodAccessFailure } from './PodAccessFailureResponse';
import type { LocalPendingToolRecovery } from '../runs/PiDurableHarnessHost';
import type { ToolRecoveryDecision } from '../runs/PiDurableToolRecovery';
import type { StoreContext } from '../chatkit/store';
import type { TaskRecordData } from '../tasks/store';
import type { AuthenticatedRequest } from '../middleware/AuthMiddleware';
import { RunStatus, type RunStatusType } from '../runs/schema';
import {
  deriveRunCommandProjection,
  resolveDataResource,
  resolveRunUrn,
  type RunCommandKind,
  type RunListOptions,
  type RunRecordData,
  type RunStepRecordData,
  type RunStore,
} from '../runs/store';
import { isWorkspaceRef } from '../workspace/types';

/** The exact owner, selected Pod and Run the committed device binding must already cover. */
export interface RunToolRecoveryOpen {
  runId: string;
  webId: string;
  podIri: string;
}

/**
 * One installed writer's tool-recovery surface for an already opened Run scope.
 *
 * The opened Run was read through the enrolled device binding's own authorized Pod context, so
 * the browser DPoP credential is never replayed to the Pod. `list` and `decide` receive no
 * caller credential, device, task or native identity.
 */
export interface RunToolRecoveryEndpoint {
  readonly run: Pick<RunRecordData, 'id' | 'runner' | 'deliveryState' | 'executionDeviceId'>;
  list(signal?: AbortSignal): Promise<readonly LocalPendingToolRecovery[] | undefined>;
  decide(
    reference: string,
    decision: ToolRecoveryDecision,
  ): Promise<'delivered' | 'duplicate' | 'closed' | 'stale' | undefined>;
}

/**
 * The device-owned tool-recovery entry for one locally accepted `pi:pi` Run.
 *
 * The installed execution resolves an existing enrollment for the exact WebID, selected Pod and
 * local device, reads the exact accepted Run with that binding's own Pod context, and only then
 * returns the writer surface. It never enrolls and never reads the Pod with the caller's token.
 */
export interface RunToolRecoveryEntrypoint {
  open(input: RunToolRecoveryOpen): Promise<RunToolRecoveryEndpoint | undefined>;
}

export interface RunHandlerOptions {
  runStore: RunStore<StoreContext>;
  liveStepBuffer?: RunLiveStepBuffer;
  notifyCancellation?: (context: StoreContext) => Promise<void>;
  publishPending?(pending: PendingLocalRunDispatch, owner: Pick<RunProjectionScope, 'webId' | 'podIri'>, context: StoreContext): Promise<void>;
  /**
   * Read the canonical Task for a bodyless manual occurrence, using the same authorized
   * context the pending projection is published with. Only the manual envelope reaches it;
   * expanded pending metadata is never re-read from the Pod here.
   */
  loadTask?(taskId: string, context: StoreContext): Promise<TaskRecordData>;
  /** Present only when this installation owns the selected local execution device. */
  toolRecovery?: RunToolRecoveryEntrypoint;
}

export function registerRunRoutes(server: ApiServer, options: RunHandlerOptions): void {
  const logger = getLoggerFor('RunHandler');
  const { runStore } = options;

  const publishPending = options.publishPending;
  const loadTask = options.loadTask;
  if (publishPending) server.post(PENDING_RUN_PROJECTION_PATH, async (request, response) => {
    const auth = request.auth;
    if (auth?.type !== 'solid' || auth.viaGatewayApiKey || auth.internalInvocation) {
      sendJson(response, 403, { error: 'A Solid session is required to publish pending Runs' });
      return;
    }
    if (!auth.requestedPodUrl) {
      sendJson(response, 400, { error: 'Select the exact Pod for this Run' });
      return;
    }
    const body = await readBoundedJsonBody(request, { limitBytes: 16 * 1024 });
    if (!body.ok) {
      sendJson(response, body.status, { error: body.error });
      return;
    }
    const parsed = readPendingRunBody(body.value);
    if (!parsed) {
      sendJson(response, 400, { error: 'Invalid pending Run metadata' });
      return;
    }
    const context = buildStoreContext(request);
    try {
      const root = await runStore.getPodBaseUrl?.(context);
      if (!root) throw new Error('Authoritative Pod storage binding unavailable');
      const podIri = normalizeVerifiedPodRoot(root);
      // The manual envelope is resolved against the Pod this store just normalized from the
      // caller's explicit Pod request; every derived resource then passes the same Pod check.
      const pending = 'manual' in parsed
        ? await resolveManualPending(parsed.manual, context, podIri, auth.webId, loadTask)
        : parsed.pending;
      if (!pending) {
        sendJson(response, 400, { error: 'Manual Run reference does not match an eligible Task' });
        return;
      }
      if (!isDispatchInExecutionPod(pending, podIri)) {
        sendJson(response, 400, { error: 'Run projection resources must belong to the selected Pod' });
        return;
      }
      await publishPending(pending, { webId: auth.webId, podIri }, context);
      response.writeHead(204, { 'Cache-Control': 'no-store' });
      response.end();
    } catch (error) {
      if (sendPodAccessFailure(response, error)) return;
      sendJson(response, 409, { error: 'Pending Run projection was not committed' });
    }
  });

  server.get('/v1/runs', async (request, response) => {
    try {
      const url = new URL(request.url ?? '', `http://${request.headers.host ?? 'localhost'}`);
      const { storeOptions, commandKind } = parseRunListRequest(url);
      const requestedLimit = storeOptions.limit;
      let runs = await runStore.listRuns(
        commandKind ? { ...storeOptions, limit: undefined } : storeOptions,
        buildStoreContext(request),
      );
      if (commandKind) {
        runs = runs.filter((run) => deriveRunCommandProjection(run.id)?.commandKind === commandKind);
      }
      if (requestedLimit) {
        runs = runs.slice(0, requestedLimit);
      }
      sendJson(response, 200, { runs: runs.map(projectRunForApi) });
    } catch (error) {
      logger.error(`Failed to list runs: ${error}`);
      sendJson(response, 400, { error: formatError(error) });
    }
  });

  server.get('/v1/runs/:runId', async (request, response, params) => {
    try {
      const url = new URL(request.url ?? '', `http://${request.headers.host ?? 'localhost'}`);
      const committed = url.searchParams.get('committed') === 'true';
      if (committed && !runStore.loadCommittedRun) throw new Error('Committed Run reads are unavailable');
      const load = committed ? runStore.loadCommittedRun! : runStore.loadRun;
      const run = await load.call(runStore, decodeURIComponent(params.runId), buildStoreContext(request));
      if (committed) response.setHeader('Cache-Control', 'no-store');
      sendJson(response, 200, { run: projectRunForApi(run) });
    } catch (error) {
      logger.error(`Failed to load run: ${error}`);
      sendJson(response, 404, { error: formatError(error) });
    }
  });

  server.get('/v1/runs/:runId/continuation', async (request, response, params) => {
    response.setHeader('Cache-Control', 'no-store');
    const auth = request.auth;
    if (auth?.type !== 'solid' || auth.viaGatewayApiKey || auth.internalInvocation || !auth.requestedPodUrl) {
      sendJson(response, 403, { error: 'Select the Pod with a Solid session' });
      return;
    }
    try {
      const id = decodeURIComponent(params.runId);
      assertCanonicalRunId(id);
      const context = buildStoreContext(request);
      const root = await runStore.getPodBaseUrl?.(context);
      if (!root || normalizeVerifiedPodRoot(root) !== normalizeVerifiedPodRoot(auth.requestedPodUrl)) {
        throw new Error('Run is outside the selected Pod');
      }
      const run = await runStore.loadRun(id, context);
      const runner = run.runner;
      const native = parseRunnerReference(runner)?.protocol === 'acp';
      const projection = { thread: resolveDataResource(root, run.thread), workspace: run.workspace, runner, createdAt: run.createdAt };
      if (run.id !== id || run.deliveryState !== 'accepted' || !run.thread || !run.executionDeviceId ||
          (runner !== 'pi:pi' && !native) || !isDispatchInExecutionPod({ projection }, normalizeVerifiedPodRoot(root))) {
        throw new Error('Run has no local continuation');
      }
      sendJson(response, 200, { continuation: {
        runId: id, targetDeviceId: run.executionDeviceId,
        projection: { thread: projection.thread, workspace: run.workspace, runner },
      } });
    } catch (error) {
      if (sendPodAccessFailure(response, error)) return;
      sendJson(response, 404, { error: 'Run continuation is unavailable' });
    }
  });

  const toolRecovery = options.toolRecovery;
  if (toolRecovery) {
    /**
     * Prove the interactive Solid principal and selected Pod, then hand the exact selection to
     * the installed device entry. That entry alone resolves the enrolled scope and reads the Run
     * with the binding's own authorized Pod context; nothing here opens the Pod with the browser
     * DPoP credential. A gateway/internal principal, foreign selection, unenrolled scope or
     * non-local Run is refused before the writer is asked anything.
     */
    const openToolRecovery = async (request: AuthenticatedRequest, runId: string): Promise<RunToolRecoveryEndpoint> => {
      const auth = request.auth;
      if (auth?.type !== 'solid' || auth.viaGatewayApiKey || auth.internalInvocation || !auth.requestedPodUrl) {
        throw new ToolRecoveryRefusal(403, 'Select the Pod with a Solid session');
      }
      assertCanonicalRunId(runId);
      const opened = await toolRecovery.open({
        runId,
        webId: auth.webId,
        podIri: auth.requestedPodUrl,
      });
      if (!opened) {
        throw new ToolRecoveryRefusal(404, 'No local tool recovery is available for this Run');
      }
      return opened;
    };

    server.get('/v1/runs/:runId/tool-recovery', async (request, response, params) => {
      response.setHeader('Cache-Control', 'no-store');
      try {
        const runId = decodeURIComponent(params.runId);
        const opened = await openToolRecovery(request, runId);
        const recoveries = await opened.list();
        if (!recoveries) {
          sendJson(response, 404, { error: 'No writable local execution is open for this Run' });
          return;
        }
        sendJson(response, 200, {
          // Only the opaque reference and liveness; no native id, path, argument or effect.
          recoveries: recoveries.map(recovery => ({ reference: recovery.reference, status: recovery.status })),
        });
      } catch (error) {
        if (sendPodAccessFailure(response, error)) return;
        if (error instanceof ToolRecoveryRefusal) {
          sendJson(response, error.status, { error: error.message });
          return;
        }
        sendJson(response, 404, { error: 'Run tool recovery is unavailable' });
      }
    });

    server.post('/v1/runs/:runId/tool-recovery', async (request, response, params) => {
      response.setHeader('Cache-Control', 'no-store');
      try {
        const runId = decodeURIComponent(params.runId);
        // Authenticate and validate the body before opening the writer: a malformed decision
        // must not cause any device read or signal.
        const auth = request.auth;
        if (auth?.type !== 'solid' || auth.viaGatewayApiKey || auth.internalInvocation || !auth.requestedPodUrl) {
          throw new ToolRecoveryRefusal(403, 'Select the Pod with a Solid session');
        }
        assertCanonicalRunId(runId);
        const body = await readBoundedJsonBody(request, { limitBytes: 4 * 1024 });
        if (!body.ok) {
          sendJson(response, body.status, { error: body.error });
          return;
        }
        const decision = parseToolRecoveryRequest(body.value);
        if (!decision) {
          sendJson(response, 400, { error: 'Provide exactly one parked reference and a confirm, retry or abandon decision' });
          return;
        }
        const opened = await toolRecovery.open({
          runId,
          webId: auth.webId,
          podIri: auth.requestedPodUrl,
        });
        if (!opened) {
          throw new ToolRecoveryRefusal(404, 'No local tool recovery is available for this Run');
        }
        const result = await opened.decide(decision.reference, decision.decision);
        if (!result) {
          sendJson(response, 404, { error: 'No writable local execution is open for this Run' });
          return;
        }
        if (result === 'closed' || result === 'stale') {
          sendJson(response, 409, { status: result });
          return;
        }
        sendJson(response, 200, { status: result });
      } catch (error) {
        if (sendPodAccessFailure(response, error)) return;
        if (error instanceof ToolRecoveryRefusal) {
          sendJson(response, error.status, { error: error.message });
          return;
        }
        sendJson(response, 404, { error: 'Run tool recovery is unavailable' });
      }
    });
  }

  server.get('/v1/runs/:runId/steps', async (request, response, params) => {
    try {
      const runId = decodeURIComponent(params.runId);
      const ownerId = request.auth ? (getWebId(request.auth) ?? getAccountId(request.auth)) : undefined;
      const hotSteps = ownerId ? options.liveStepBuffer?.get(runId, ownerId) : undefined;
      const steps = hotSteps ?? await runStore.loadRunSteps(runId, buildStoreContext(request));
      sendJson(response, 200, { steps: steps.map(projectRunStepForApi) });
    } catch (error) {
      logger.error(`Failed to load run steps: ${error}`);
      sendJson(response, 404, { error: formatError(error) });
    }
  });

  server.post('/v1/runs/:runId/cancel', async (request, response, params) => {
    try {
      const context = buildStoreContext(request);
      const run = await cancelRun({
        store: runStore, runId: decodeURIComponent(params.runId), context,
        resourceIri: value => resolveRunResource(value, context),
      });
      if (run.cancelRequestedAt !== undefined) {
        void options.notifyCancellation?.(context).catch(() => logger.debug('The device will retry Run cancellation'));
      }

      sendJson(response, 200, { run: projectRunForApi(run) });
    } catch (error) {
      logger.error(`Failed to cancel run: ${error}`);
      sendJson(response, 404, { error: formatError(error) });
    }
  });
}

type RunCommandProjectionData = {
  commandKind?: RunCommandKind;
  surfaceId?: string;
};

type RunApiData = RunRecordData & RunCommandProjectionData;
type RunStepApiData = RunStepRecordData & RunCommandProjectionData;

function projectRunForApi(run: RunRecordData): RunApiData {
  return {
    ...run,
    ...deriveRunCommandProjection(run.id),
  };
}

function projectRunStepForApi(step: RunStepRecordData): RunStepApiData {
  return {
    ...step,
    ...deriveRunCommandProjection(step.runId || step.id),
  };
}

function parseRunListRequest(url: URL): { storeOptions: RunListOptions; commandKind?: RunCommandKind } {
  const workspace = url.searchParams.get('workspace') ?? undefined;
  if (workspace && !isWorkspaceRef(workspace)) {
    throw new Error('workspace must be an http(s):// or file:// workspace reference');
  }

  return {
    storeOptions: {
      task: url.searchParams.get('task') ?? undefined,
      thread: url.searchParams.get('thread') ?? undefined,
      workspace,
      status: parseRunStatus(url.searchParams.get('status')),
      limit: parseOptionalNumber(url.searchParams.get('limit')),
    },
    commandKind: parseCommandKind(url.searchParams.get('commandKind')),
  };
}

function parseCommandKind(value: string | null): RunCommandKind | undefined {
  if (!value) {
    return undefined;
  }
  if (value === 'chat' || value === 'task') {
    return value;
  }
  throw new Error('commandKind must be chat or task');
}

function parseRunStatus(value: string | null): RunStatusType | undefined {
  if (!value) {
    return undefined;
  }
  if (
    value === RunStatus.QUEUED
    || value === RunStatus.RUNNING
    || value === RunStatus.WAITING_INPUT
    || value === RunStatus.WAITING_RUNNER
    || value === RunStatus.COMPLETED
    || value === RunStatus.FAILED
    || value === RunStatus.CANCELLED
  ) {
    return value;
  }
  throw new Error(`Unknown run status: ${value}`);
}

function parseOptionalNumber(value: string | null): number | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function buildStoreContext(request: AuthenticatedRequest): StoreContext {
  const auth = request.auth;
  const userId = auth ? getWebId(auth) ?? getAccountId(auth) ?? 'anonymous' : 'anonymous';
  return {
    userId,
    auth,
  };
}

function resolveRunResource(run: RunRecordData, context: StoreContext): string {
  const auth = context.auth as { webId?: unknown } | undefined;
  const webId = typeof auth?.webId === 'string' ? auth.webId : undefined;
  const podBaseUrl = webId ? resolvePodBaseUrl(webId) : undefined;
  if (podBaseUrl) {
    return resolveDataResource(podBaseUrl, run.id);
  }
  return resolveRunUrn(run.id);
}

function resolvePodBaseUrl(webId: string): string | undefined {
  try {
    const url = new URL(webId);
    url.hash = '';
    url.search = '';
    const normalizedPath = url.pathname.replace(/\/+$/, '');
    if (!normalizedPath.endsWith('/profile/card')) {
      return undefined;
    }
    url.pathname = normalizedPath.slice(0, -'/profile/card'.length) || '/';
    return url.toString().replace(/\/$/, '');
  } catch {
    return undefined;
  }
}

class ToolRecoveryRefusal extends Error {
  public constructor(public readonly status: 403 | 404, message: string) {
    super(message);
  }
}

const TOOL_RECOVERY_REFERENCE = /^tool_recovery_[a-f0-9]{32}$/u;
const TOOL_RECOVERY_ACTIONS = new Set(['confirm', 'retry', 'abandon']);
/** Top-level markers that belong to the bodyless occurrence envelope, never to a Run projection. */
const MANUAL_LOCAL_RUN_MARKERS = ['kind', 'schedule', 'invocationId'] as const;

/** Either the expanded origin projection or the bodyless manual occurrence envelope. */
type ParsedPendingRunBody = { manual: ManualLocalRunReference } | { pending: PendingLocalRunDispatch };

/**
 * Read one pending Run publication body against exactly one of the two accepted contracts, or
 * `undefined` when neither holds.
 *
 * The expanded projection keeps its current parser, executor check and resource validation. The
 * shared strict parser owns the exact six-field manual contract; this helper only decides which
 * contract the body must satisfy, so a body carrying an occurrence marker is never re-read as a
 * projection and any extra, missing, non-manual or malformed field stays a refusal.
 */
function readPendingRunBody(value: unknown): ParsedPendingRunBody | undefined {
  if (hasManualLocalRunMarker(value)) {
    try {
      return { manual: parseManualLocalRunReference(value) };
    } catch {
      return undefined;
    }
  }
  try {
    const pending = parsePendingLocalRun(value);
    if (!parseRunnerReference(pending.projection.runner)) return undefined;
    return { pending };
  } catch {
    return undefined;
  }
}

/** Whether the body claims to be the bodyless occurrence envelope rather than a projection. */
function hasManualLocalRunMarker(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const body = value as Record<string, unknown>;
  return MANUAL_LOCAL_RUN_MARKERS.some(field => Object.prototype.hasOwnProperty.call(body, field));
}

/**
 * Turn a bodyless manual occurrence into pending metadata, or `undefined` when it names no
 * eligible origin resource.
 *
 * The canonical Task is read only with the same authorized context and after the store resolved
 * and normalized this session's authoritative Pod. The pure helper then proves the real Task
 * assigns exactly this device and carries the active owner grant, status and runner. A missing
 * Task, a foreign scope and an ineligible Task are non-publishing refusals that reveal no Task
 * body, provider identity or storage detail; a Pod access failure keeps propagating to its
 * existing mapping.
 */
async function resolveManualPending(
  reference: ManualLocalRunReference,
  context: StoreContext,
  podIri: string,
  webId: string,
  loadTask: RunHandlerOptions['loadTask'],
): Promise<PendingLocalRunDispatch | undefined> {
  if (!loadTask) throw new Error('A bodyless manual Run requires the canonical Task reader');
  try {
    const task = await loadTask(reference.taskId, context);
    return projectPendingManualLocalRun(reference, task, { webId, podIri, deviceId: reference.targetDeviceId });
  } catch (error) {
    if (podAccessFailureResponse(error)) throw error;
    return undefined;
  }
}

/**
 * Parse the single public decision body. The reference is the only operation identifier a caller
 * may send; no Run, attempt, task, conversation or submission id is accepted.
 */
function parseToolRecoveryRequest(value: unknown): { reference: string; decision: ToolRecoveryDecision } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const body = value as { reference?: unknown; action?: unknown; note?: unknown };
  const keys = Object.keys(body);
  if (keys.some(key => !['reference', 'action', 'note'].includes(key))) return undefined;
  if (typeof body.reference !== 'string' || !TOOL_RECOVERY_REFERENCE.test(body.reference)) return undefined;
  if (typeof body.action !== 'string' || !TOOL_RECOVERY_ACTIONS.has(body.action)) return undefined;
  if (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 1024)) return undefined;
  return {
    reference: body.reference,
    decision: {
      action: body.action as ToolRecoveryDecision['action'],
      ...(body.note === undefined ? {} : { note: body.note }),
    },
  };
}

function sendJson(response: ServerResponse, status: number, data: unknown): void {
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify(data));
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
