import * as fs from 'node:fs';
import * as path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { getLoggerFor } from 'global-logger-factory';
import type { ApiServer } from '../ApiServer';
import type { AuthenticatedRequest } from '../middleware/AuthMiddleware';
import type { AgentActorTokenContext, SolidAuthContext } from '../auth/AuthContext';
import type { PodAccessFetchProvider } from '../ai-gateway/pod/OwnerPodAccess';
import { isPodAccessFailure } from '../ai-gateway/pod/OwnerPodAccess';
import type { StoreContext } from '../chatkit/store';
import type { RunRecordData, RunStore } from '../runs/store';
import type { TaskRecordData, TaskStore } from '../tasks/store';
import { isWorkspaceRef, type WorkspaceRef } from '../workspace/types';
import {
  advanceCausalChain,
  CausalChainError,
  createRootCausalChain,
  DEFAULT_CAUSAL_CHAIN_MAX_VISITS_PER_AGENT,
  readCausalChain,
  type CausalChain,
} from '../runs/CausalChain';
import {
  buildPodSparqlSchemaSummary,
  executeReadOnlyPodSparql,
  formatPodSparqlSchemaAsText,
  PodSparqlError,
} from '../runs/PodSparqlQuery';
import type { SuperAgentHost } from '../runs/SuperAgentHost';
import {
  clampInheritedBudget,
  mapReviewVerdictToReportOutcome,
  normalizeOwnedPaths,
  sameTaskRefId,
  SUPERAGENT_ORCHESTRATION_TOOL_NAMES,
  SuperAgentOrchestrationError,
  type ReviewReportVerdict,
  type SuperAgentBudgetLimits,
} from '../runs/SuperAgentTools';

const MAX_BODY_BYTES = 256 * 1024;
const VALID_VERDICTS = new Set<ReviewReportVerdict>(['approved', 'rejected', 'change_requested']);
const logger = getLoggerFor('SuperAgentHttpHandler');

export interface AgentTaskControlOptions {
  superAgentHost: SuperAgentHost<StoreContext>;
  store: RunStore<StoreContext> & TaskStore<StoreContext>;
}

export interface PodSparqlAndReportHandlerOptions extends AgentTaskControlOptions {
  podAccess: PodAccessFetchProvider;
  podBaseUrlResolver: (webId: string) => Promise<string | undefined>;
}

/**
 * Registers the thin standard resource routes shared across human sessions and
 * scoped agent invocation tokens (`xpod_inv_v1`):
 * - GET  /v1/pod/sparql/schema
 * - POST /v1/pod/sparql
 * - POST /api/reports
 *
 * Task dispatch (`POST /api/tasks`) and cancellation (`POST /api/tasks/:taskId/cancel`)
 * are hosted on the canonical task routes in `TaskHandler.ts` using the exported helpers below.
 */
export function registerPodSparqlAndReportRoutes(
  server: ApiServer,
  options: PodSparqlAndReportHandlerOptions,
): void {
  server.get('/v1/pod/sparql/schema', async (request, response) => {
    const auth = requireSparqlReadAuth(request, response);
    if (!auth) {
      return;
    }
    const summary = buildPodSparqlSchemaSummary();
    logger.info(`[SuperAgentControlPlane] ${JSON.stringify({
      route: 'GET /v1/pod/sparql/schema',
      actorRole: auth.actor?.agentRole,
      actorId: auth.actor?.agentId,
    })}`);
    const accept = typeof request.headers.accept === 'string' ? request.headers.accept : '';
    if (accept.includes('text/plain') && !accept.includes('application/json')) {
      response.statusCode = 200;
      response.setHeader('Content-Type', 'text/plain; charset=utf-8');
      response.end(formatPodSparqlSchemaAsText(summary));
      return;
    }
    sendJson(response, 200, summary);
  });

  server.post('/v1/pod/sparql', async (request, response) => {
    const auth = requireSparqlReadAuth(request, response);
    if (!auth) {
      return;
    }

    let query: unknown;
    let scope: unknown;
    let timeoutMs: number | undefined;

    try {
      const contentType = (request.headers['content-type'] ?? '').toLowerCase();
      const rawBody = await readBodyText(request);
      if (contentType.includes('application/sparql-query') || contentType.includes('text/plain')) {
        query = rawBody;
        const parsedUrl = new URL(request.url ?? '/v1/pod/sparql', 'http://localhost');
        const queryScope = parsedUrl.searchParams.get('scope');
        if (queryScope !== null) {
          scope = queryScope;
        }
      } else {
        const parsed = parseJsonBody(rawBody);
        query = parsed.query;
        scope = parsed.scope;
        if (typeof parsed.timeoutMs === 'number' && Number.isFinite(parsed.timeoutMs)) {
          timeoutMs = parsed.timeoutMs;
        }
      }
    } catch (error) {
      sendJson(response, 400, {
        ok: false,
        error: {
          code: 'INVALID_REQUEST',
          message: error instanceof Error ? error.message : String(error),
        },
      });
      return;
    }

    let podBaseUrl: string | undefined;
    try {
      podBaseUrl = await options.podBaseUrlResolver(auth.webId);
    } catch (error) {
      sendJson(response, 502, {
        ok: false,
        error: {
          code: 'POD_RESOLUTION_FAILED',
          message: error instanceof Error ? error.message : String(error),
        },
      });
      return;
    }
    if (!podBaseUrl) {
      sendJson(response, 404, {
        ok: false,
        error: {
          code: 'POD_NOT_FOUND',
          message: `Unable to resolve Pod base URL for ${auth.webId}`,
        },
      });
      return;
    }

    let podFetch: typeof fetch | undefined;
    try {
      podFetch = await options.podAccess.getPodFetch(auth.webId, {
        auth,
        podBaseUrl,
        ...(auth.taskCredential ? { taskCredential: auth.taskCredential } : {}),
      });
    } catch (error) {
      handleControlPlaneError(response, error);
      return;
    }
    if (!podFetch) {
      sendJson(response, 401, {
        ok: false,
        error: {
          code: 'POD_ACCESS_UNAVAILABLE',
          message: 'Pod credential is unavailable, revoked, or rotated',
        },
      });
      return;
    }

    try {
      const result = await executeReadOnlyPodSparql({
        podBaseUrl,
        fetchImpl: podFetch,
        query: query as string,
        scope: scope as string | undefined,
        timeoutMs,
      });
      logger.info(`[SuperAgentControlPlane] ${JSON.stringify({
        route: 'POST /v1/pod/sparql',
        actorRole: auth.actor?.agentRole,
        actorId: auth.actor?.agentId,
        scope: result.scope,
        query: String(query ?? '').slice(0, 2000),
        ...('rowCount' in result ? { rowCount: result.rowCount, truncated: result.truncated } : { boolean: result.boolean }),
      })}`);
      sendJson(response, 200, { ok: true, ...result });
    } catch (error) {
      handleControlPlaneError(response, error);
    }
  });

  server.post('/api/reports', async (request, response) => {
    await handleReportSubmit(request, response, options);
  });
}

/**
 * Handles `POST /api/tasks` when authenticated via an agent invocation token
 * carrying `orchestrate:tasks` + signed `actor.agentRole === 'superagent'`.
 */
export async function handleOrchestratedTaskDispatch(
  request: AuthenticatedRequest,
  response: ServerResponse,
  options: AgentTaskControlOptions,
): Promise<void> {
  const authInfo = requireSuperAgentOrchestrationAuth(request, response);
  if (!authInfo) {
    return;
  }
  const { auth, actor } = authInfo;

  let body: Record<string, unknown>;
  try {
    body = parseJsonBody(await readBodyText(request));
  } catch (error) {
    sendJson(response, 400, {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: error instanceof Error ? error.message : String(error),
      },
    });
    return;
  }

  const instruction = nonEmptyString(body.instruction) ?? nonEmptyString(body.prompt);
  if (!instruction) {
    sendJson(response, 400, {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'instruction must be a non-empty string',
      },
    });
    return;
  }

  const storeContext = buildStoreContext(auth);
  let ownedPaths: string[] | undefined;
  try {
    ownedPaths = normalizeOwnedPaths(body.ownedPaths);
  } catch (error) {
    handleControlPlaneError(response, error);
    return;
  }

  const dependsOnTaskIds = normalizeStringList(body.dependsOnTaskIds);
  const supersedesTaskId = nonEmptyString(body.supersedesTaskId);
  const targetAgentId = nonEmptyString(body.targetAgentId) ?? nonEmptyString(body.agentId) ?? 'worker';

  try {
    const authoritative = await loadAuthoritativeActorState(
      options.store,
      actor,
      storeContext,
      { requireAuthoritativeRun: true },
    );

    if (supersedesTaskId && authoritative.taskId && sameTaskRefId(supersedesTaskId, authoritative.taskId)) {
      throw new SuperAgentOrchestrationError(
        'SELF_CANCELLATION_FORBIDDEN',
        'Cannot supersede or cancel the currently executing SuperAgent task',
      );
    }

    if (!authoritative.workspace || !isWorkspaceRef(authoritative.workspace)) {
      throw new SuperAgentOrchestrationError(
        'INVALID_ARGUMENT',
        'Authoritative parent workspace is unavailable; refusing to dispatch worker task',
      );
    }
    const requestedWorkspace = nonEmptyString(body.workspace);
    const workspace: WorkspaceRef = requestedWorkspace
      ? assertWorkspaceWithinParent(requestedWorkspace, authoritative.workspace)
      : authoritative.workspace;

    // Never trust causalChain from the HTTP request body; always derive from authoritative Run/Task state.
    const nextCausalChain = advanceCausalChain(authoritative.causalChain, targetAgentId, {
      parentRunId: actor.runId,
      parentTaskId: authoritative.taskId,
      maxVisitsPerAgent: DEFAULT_CAUSAL_CHAIN_MAX_VISITS_PER_AGENT,
    });

    const requestedBudget = readBudgetLimits(body.budget);
    const inheritedBudget = clampInheritedBudget(authoritative.budget, requestedBudget);

    const sanitizedAllowed = normalizeStringList(body.allowedTools)?.filter(
      (tool) => !SUPERAGENT_ORCHESTRATION_TOOL_NAMES.has(tool.toLowerCase()),
    );
    const sanitizedDisallowed = Array.from(new Set([
      ...(normalizeStringList(body.disallowedTools) ?? []),
      ...SUPERAGENT_ORCHESTRATION_TOOL_NAMES,
    ]));

    const result = await options.superAgentHost.dispatchWorkerTask({
      title: nonEmptyString(body.title),
      instruction,
      targetAgentId,
      workspace,
      contextRefs: normalizeStringList(body.contextRefs),
      ...(ownedPaths ? { ownedPaths } : {}),
      ...(dependsOnTaskIds ? { dependsOnTaskIds } : {}),
      ...(supersedesTaskId ? { supersedesTaskId } : {}),
      ...(sanitizedAllowed && sanitizedAllowed.length > 0 ? { allowedTools: sanitizedAllowed } : {}),
      disallowedTools: sanitizedDisallowed,
      model: nonEmptyString(body.model),
      runner: nonEmptyString(body.runner),
      agentRole: 'worker',
      parentTaskId: authoritative.taskId,
      parentRunId: actor.runId,
      parentThreadId: actor.threadId,
      notifyAgentId: body.notifyOnFinish === false ? undefined : actor.agentId,
      causalChain: nextCausalChain,
      budget: inheritedBudget,
      ...(typeof body.waitForCompletion === 'boolean' ? { waitForCompletion: body.waitForCompletion } : {}),
      storeContext,
    });

    logger.info(`[SuperAgentControlPlane] ${JSON.stringify({
      route: 'POST /api/tasks',
      actorRole: actor.agentRole,
      actorId: actor.agentId,
      targetAgentId,
      taskId: result.taskId,
      ownedPaths: result.ownedPaths,
      supersedesTaskId: result.supersedesTaskId,
    })}`);
    sendJson(response, 200, { ok: true, ...result });
  } catch (error) {
    handleControlPlaneError(response, error);
  }
}

/**
 * Handles `POST /api/tasks/:taskId/cancel` for both scoped SuperAgent tokens
 * (with self-cancellation protection via signed `actor`) and interactive Solid callers.
 */
export async function handleTaskCancel(
  request: AuthenticatedRequest,
  response: ServerResponse,
  params: Record<string, string>,
  options: AgentTaskControlOptions,
): Promise<void> {
  const authInfo = requireOrchestrateOrInteractiveAuth(request, response);
  if (!authInfo) {
    return;
  }
  const { auth, actor } = authInfo;

  let taskId: string;
  try {
    taskId = decodeURIComponent(params.taskId ?? '').trim();
  } catch {
    sendJson(response, 400, {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'Malformed taskId path parameter' },
    });
    return;
  }
  if (!taskId) {
    sendJson(response, 400, {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'taskId is required' },
    });
    return;
  }

  let body: Record<string, unknown>;
  try {
    const raw = await readBodyText(request);
    body = raw.trim().length > 0 ? parseJsonBody(raw) : {};
  } catch (error) {
    sendJson(response, 400, {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: error instanceof Error ? error.message : String(error),
      },
    });
    return;
  }

  const reason = nonEmptyString(body.reason);
  if (!reason) {
    sendJson(response, 400, {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'reason must be a non-empty string' },
    });
    return;
  }

  const storeContext = buildStoreContext(auth);
  try {
    const authoritative = actor
      ? await loadAuthoritativeActorState(options.store, actor, storeContext)
      : undefined;
    const result = await options.superAgentHost.cancelTaskRun({
      taskId,
      reason,
      supersededByTaskId: nonEmptyString(body.supersededByTaskId),
      callerTaskId: authoritative?.taskId,
      callerRunId: actor?.runId,
      storeContext,
    });
    logger.info(`[SuperAgentControlPlane] ${JSON.stringify({
      route: 'POST /api/tasks/:taskId/cancel',
      actorRole: actor?.agentRole,
      actorId: actor?.agentId,
      taskId: result.taskId,
      supersededByTaskId: nonEmptyString(body.supersededByTaskId),
    })}`);
    sendJson(response, 200, { ok: true, ...result });
  } catch (error) {
    handleControlPlaneError(response, error);
  }
}

/**
 * Handles `POST /api/reports` for both scoped SuperAgent tokens and interactive Solid callers.
 */
export async function handleReportSubmit(
  request: AuthenticatedRequest,
  response: ServerResponse,
  options: AgentTaskControlOptions,
): Promise<void> {
  const authInfo = requireOrchestrateOrInteractiveAuth(request, response);
  if (!authInfo) {
    return;
  }
  const { auth, actor } = authInfo;

  let body: Record<string, unknown>;
  try {
    body = parseJsonBody(await readBodyText(request));
  } catch (error) {
    sendJson(response, 400, {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: error instanceof Error ? error.message : String(error),
      },
    });
    return;
  }

  const taskId = nonEmptyString(body.taskId);
  const summary = nonEmptyString(body.summary);
  const verdict = body.verdict as ReviewReportVerdict | undefined;
  if (!taskId) {
    sendJson(response, 400, {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'taskId must be a non-empty string' },
    });
    return;
  }
  if (!verdict || !VALID_VERDICTS.has(verdict)) {
    sendJson(response, 400, {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'verdict must be one of "approved", "rejected", "change_requested"' },
    });
    return;
  }
  if (!summary) {
    sendJson(response, 400, {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'summary must be a non-empty string' },
    });
    return;
  }

  const storeContext = buildStoreContext(auth);
  try {
    const authoritative = actor
      ? await loadAuthoritativeActorState(options.store, actor, storeContext)
      : undefined;
    // Never trust client-supplied reviewerAgentId; derive strictly from signed actor or authenticated WebID.
    const reviewerAgentId = actor?.agentId ?? auth.webId;
    const causalChain = authoritative?.causalChain ?? createRootCausalChain({
      rootTriggerId: taskId,
      agentId: reviewerAgentId,
    });
    const result = await options.superAgentHost.submitReviewReport({
      taskId,
      runId: nonEmptyString(body.runId),
      reviewerAgentId,
      verdict,
      reportOutcome: mapReviewVerdictToReportOutcome(verdict),
      summary,
      evidenceIds: normalizeStringList(body.evidenceIds) ?? [],
      findings: normalizeStringList(body.findings) ?? [],
      nextAction: nonEmptyString(body.nextAction),
      causalChain,
      storeContext,
    });
    logger.info(`[SuperAgentControlPlane] ${JSON.stringify({
      route: 'POST /api/reports',
      actorRole: actor?.agentRole,
      actorId: actor?.agentId,
      taskId: result.taskId,
      reportId: result.reportId,
      verdict: result.verdict,
      evidenceCount: result.evidenceIds.length,
    })}`);
    sendJson(response, 200, { ok: true, ...result });
  } catch (error) {
    handleControlPlaneError(response, error);
  }
}

function requireSparqlReadAuth(
  request: AuthenticatedRequest,
  response: ServerResponse,
): SolidAuthContext | undefined {
  const auth = request.auth;
  if (!auth || auth.type !== 'solid') {
    sendJson(response, 401, {
      ok: false,
      error: { code: 'UNAUTHORIZED', message: 'Authentication required' },
    });
    return undefined;
  }
  if ((auth.viaGatewayApiKey || auth.internalInvocation) && !auth.scopes?.includes('sparql:read')) {
    sendJson(response, 403, {
      ok: false,
      error: { code: 'FORBIDDEN', message: 'Missing required sparql:read scope' },
    });
    return undefined;
  }
  return auth;
}

function requireSuperAgentOrchestrationAuth(
  request: AuthenticatedRequest,
  response: ServerResponse,
): { auth: SolidAuthContext; actor: AgentActorTokenContext } | undefined {
  const auth = request.auth;
  if (!auth || auth.type !== 'solid') {
    sendJson(response, 401, {
      ok: false,
      error: { code: 'UNAUTHORIZED', message: 'Authentication required' },
    });
    return undefined;
  }
  if (auth.actor?.agentRole !== 'superagent' || !auth.scopes?.includes('orchestrate:tasks')) {
    sendJson(response, 403, {
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: 'SuperAgent orchestrate:tasks scope and signed actor identity are required',
      },
    });
    return undefined;
  }
  return { auth, actor: auth.actor };
}

function requireOrchestrateOrInteractiveAuth(
  request: AuthenticatedRequest,
  response: ServerResponse,
): { auth: SolidAuthContext; actor?: AgentActorTokenContext } | undefined {
  const auth = request.auth;
  if (!auth || auth.type !== 'solid') {
    sendJson(response, 401, {
      ok: false,
      error: { code: 'UNAUTHORIZED', message: 'Authentication required' },
    });
    return undefined;
  }
  if (auth.internalInvocation || auth.viaGatewayApiKey) {
    if (auth.actor?.agentRole !== 'superagent' || !auth.scopes?.includes('orchestrate:tasks')) {
      sendJson(response, 403, {
        ok: false,
        error: {
          code: 'FORBIDDEN',
          message: 'SuperAgent orchestrate:tasks scope and signed actor identity are required',
        },
      });
      return undefined;
    }
    return { auth, actor: auth.actor };
  }
  return { auth };
}

function buildStoreContext(auth: SolidAuthContext): StoreContext {
  return {
    userId: auth.webId,
    auth,
    ...(auth.taskCredential ? { taskCredential: auth.taskCredential } : {}),
  };
}

async function loadAuthoritativeActorState(
  store: RunStore<StoreContext> & TaskStore<StoreContext>,
  actor: AgentActorTokenContext,
  context: StoreContext,
  options: { requireAuthoritativeRun?: boolean } = {},
): Promise<{
  taskId?: string;
  workspace?: string;
  causalChain: CausalChain;
  budget?: SuperAgentBudgetLimits;
}> {
  let run: RunRecordData | undefined;
  try {
    run = await store.loadRun(actor.runId, context);
  } catch (error) {
    rethrowIfPodAuthError(error);
    if (options.requireAuthoritativeRun) {
      throw new SuperAgentOrchestrationError(
        'INVALID_ARGUMENT',
        `Unable to load authoritative SuperAgent run: ${actor.runId}`,
      );
    }
    run = undefined;
  }

  const effectiveTaskId = actor.taskId ?? nonEmptyString(run?.task);
  let task: TaskRecordData | undefined;
  if (effectiveTaskId) {
    try {
      task = await store.loadTask(effectiveTaskId, context);
    } catch (error) {
      rethrowIfPodAuthError(error);
      task = undefined;
    }
  }

  const persistedChain = readCausalChain(run?.metadata?.causalChain)
    ?? readCausalChain(task?.metadata?.causalChain);
  if (options.requireAuthoritativeRun && !run) {
    throw new SuperAgentOrchestrationError(
      'INVALID_ARGUMENT',
      `Authoritative SuperAgent run is missing: ${actor.runId}`,
    );
  }
  const causalChain = persistedChain ?? createRootCausalChain({
    rootTriggerId: actor.runId,
    agentId: actor.agentId,
  });

  const workspace = nonEmptyString(run?.workspace) ?? nonEmptyString(task?.workspace);
  const budget = readBudgetLimits(run?.metadata?.budget) ?? readBudgetLimits(task?.metadata?.budget);

  return {
    ...(effectiveTaskId ? { taskId: effectiveTaskId } : {}),
    ...(workspace ? { workspace } : {}),
    causalChain,
    ...(budget ? { budget } : {}),
  };
}

function rethrowIfPodAuthError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  if (isPodAccessFailure(message) || /unavailable or revoked|inactive or expired/iu.test(message)) {
    throw error;
  }
}

export function assertWorkspaceWithinParent(
  requestedRaw: string,
  parentRaw: WorkspaceRef,
): WorkspaceRef {
  const requested = requestedRaw.trim();
  if (!isWorkspaceRef(requested)) {
    throw new SuperAgentOrchestrationError(
      'INVALID_ARGUMENT',
      `Invalid workspace reference: ${requestedRaw}`,
    );
  }
  if (/[\0\r\n\\]/u.test(requested) || /%(?:2e|2f|5c|25|00)/iu.test(requested)) {
    throw new SuperAgentOrchestrationError(
      'INVALID_ARGUMENT',
      `Requested workspace contains forbidden traversal or encoding: ${requestedRaw}`,
    );
  }

  let reqUrl: URL;
  let parentUrl: URL;
  try {
    reqUrl = new URL(requested);
    parentUrl = new URL(parentRaw);
  } catch {
    throw new SuperAgentOrchestrationError(
      'INVALID_ARGUMENT',
      `Invalid workspace URL: ${requestedRaw}`,
    );
  }

  if (reqUrl.protocol !== parentUrl.protocol) {
    throw new SuperAgentOrchestrationError(
      'INVALID_ARGUMENT',
      `Requested workspace protocol (${reqUrl.protocol}) does not match parent workspace (${parentUrl.protocol})`,
    );
  }
  if (reqUrl.username || reqUrl.password || reqUrl.search || reqUrl.hash) {
    throw new SuperAgentOrchestrationError(
      'INVALID_ARGUMENT',
      'Requested workspace must not contain credentials, query strings, or fragments',
    );
  }

  // Reject any literal dot segments before normalization so `..` traversal cannot sneak past URL parsing.
  const rawPathPortion = requested.slice(requested.indexOf('://') + 3);
  const firstSlash = rawPathPortion.indexOf('/');
  const rawPathname = firstSlash >= 0 ? rawPathPortion.slice(firstSlash) : '/';
  if (rawPathname.split('/').some((segment) => segment === '.' || segment === '..')) {
    throw new SuperAgentOrchestrationError(
      'INVALID_ARGUMENT',
      `Requested workspace must not contain dot segments: ${requestedRaw}`,
    );
  }

  if (reqUrl.protocol === 'http:' || reqUrl.protocol === 'https:') {
    if (reqUrl.origin !== parentUrl.origin) {
      throw new SuperAgentOrchestrationError(
        'INVALID_ARGUMENT',
        'Requested HTTP workspace must share the parent workspace origin',
      );
    }
    const decodedReq = decodePathnameStrict(reqUrl.pathname, requestedRaw);
    const decodedParent = decodePathnameStrict(parentUrl.pathname, parentRaw);
    const normReq = decodedReq.replace(/\/+$/u, '') || '/';
    const normParent = decodedParent.replace(/\/+$/u, '') || '/';
    const within = normReq === normParent
      || (normParent === '/' ? normReq.startsWith('/') : normReq.startsWith(`${normParent}/`));
    if (!within) {
      throw new SuperAgentOrchestrationError(
        'INVALID_ARGUMENT',
        'Requested workspace escapes parent workspace boundary',
      );
    }
    return requested;
  }

  if (reqUrl.protocol === 'file:') {
    const reqHost = normalizeFileAuthority(reqUrl.hostname);
    const parentHost = normalizeFileAuthority(parentUrl.hostname);
    if (reqHost !== parentHost) {
      throw new SuperAgentOrchestrationError(
        'INVALID_ARGUMENT',
        'Requested file workspace host does not match parent workspace host',
      );
    }
    const decodedReqPath = decodePathnameStrict(reqUrl.pathname, requestedRaw);
    const decodedParentPath = decodePathnameStrict(parentUrl.pathname, parentRaw);
    const resolvedReq = path.resolve(decodedReqPath);
    const resolvedParent = path.resolve(decodedParentPath);
    if (!isPathWithin(resolvedReq, resolvedParent)) {
      throw new SuperAgentOrchestrationError(
        'INVALID_ARGUMENT',
        'Requested workspace escapes parent workspace boundary',
      );
    }
    const realReq = resolveRealpathWithAncestors(resolvedReq);
    const realParent = resolveRealpathWithAncestors(resolvedParent);
    if (!isPathWithin(realReq, realParent)) {
      throw new SuperAgentOrchestrationError(
        'INVALID_ARGUMENT',
        'Requested workspace resolves outside parent workspace via symlink',
      );
    }
    return requested;
  }

  throw new SuperAgentOrchestrationError(
    'INVALID_ARGUMENT',
    `Unsupported workspace protocol: ${reqUrl.protocol}`,
  );
}

function normalizeFileAuthority(hostname: string): string {
  const lower = hostname.trim().toLowerCase();
  return lower === '' || lower === 'localhost' ? 'localhost' : lower;
}

function decodePathnameStrict(pathname: string, raw: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw new SuperAgentOrchestrationError(
      'INVALID_ARGUMENT',
      `Requested workspace contains malformed percent-encoding: ${raw}`,
    );
  }
  if (/[\0\r\n\\]/u.test(decoded)) {
    throw new SuperAgentOrchestrationError(
      'INVALID_ARGUMENT',
      `Requested workspace contains forbidden characters: ${raw}`,
    );
  }
  if (decoded.split('/').some((segment) => segment === '.' || segment === '..')) {
    throw new SuperAgentOrchestrationError(
      'INVALID_ARGUMENT',
      `Requested workspace must not contain dot segments: ${raw}`,
    );
  }
  return decoded;
}

function isPathWithin(target: string, parent: string): boolean {
  const normalizedTarget = path.resolve(target);
  const normalizedParent = path.resolve(parent);
  if (normalizedTarget === normalizedParent) {
    return true;
  }
  const prefix = normalizedParent.endsWith(path.sep) ? normalizedParent : `${normalizedParent}${path.sep}`;
  return normalizedTarget.startsWith(prefix);
}

function resolveRealpathWithAncestors(targetPath: string): string {
  let current = path.resolve(targetPath);
  const trailing: string[] = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      return path.resolve(targetPath);
    }
    trailing.unshift(path.basename(current));
    current = parent;
  }
  try {
    const resolvedBase = fs.realpathSync(current);
    return trailing.length > 0 ? path.join(resolvedBase, ...trailing) : resolvedBase;
  } catch {
    return path.resolve(targetPath);
  }
}

function handleControlPlaneError(response: ServerResponse, error: unknown): void {
  if (error instanceof PodSparqlError) {
    const statusCode = isPodAccessFailure(error.message) ? 401 : error.statusCode;
    sendJson(response, statusCode, {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
      },
    });
    return;
  }
  if (error instanceof CausalChainError) {
    sendJson(response, 409, {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        ...(error.nextAgentId ? { nextAgentId: error.nextAgentId } : {}),
        ...(error.chain ? { causalChain: error.chain } : {}),
      },
    });
    return;
  }
  if (error instanceof SuperAgentOrchestrationError) {
    const statusCode = error.code === 'TASK_NOT_FOUND'
      ? 404
      : error.code === 'INVALID_ARGUMENT'
        ? 400
        : 409;
    sendJson(response, statusCode, {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        ...error.details,
      },
    });
    return;
  }

  const message = error instanceof Error ? error.message : String(error);
  if (isPodAccessFailure(message) || /unavailable or revoked|inactive or expired/iu.test(message)) {
    sendJson(response, 401, {
      ok: false,
      error: {
        code: 'POD_ACCESS_UNAVAILABLE',
        message,
      },
    });
    return;
  }

  sendJson(response, 500, {
    ok: false,
    error: {
      code: 'INTERNAL_ERROR',
      message,
    },
  });
}

async function readBodyText(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new Error(`Request body exceeds ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseJsonBody(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Request body must be valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeStringList(values: unknown): string[] | undefined {
  if (!Array.isArray(values)) {
    return undefined;
  }
  const normalized = values
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return normalized.length > 0 ? Array.from(new Set(normalized)) : undefined;
}

function readBudgetLimits(value: unknown): SuperAgentBudgetLimits | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const result: SuperAgentBudgetLimits = {};
  if (typeof record.maxRuns === 'number' && Number.isFinite(record.maxRuns) && record.maxRuns > 0) {
    result.maxRuns = Math.floor(record.maxRuns);
  }
  if (typeof record.maxTokens === 'number' && Number.isFinite(record.maxTokens) && record.maxTokens > 0) {
    result.maxTokens = Math.floor(record.maxTokens);
  }
  if (typeof record.maxDurationMs === 'number' && Number.isFinite(record.maxDurationMs) && record.maxDurationMs > 0) {
    result.maxDurationMs = Math.floor(record.maxDurationMs);
  }
  if (typeof record.maxCostUsd === 'number' && Number.isFinite(record.maxCostUsd) && record.maxCostUsd > 0) {
    result.maxCostUsd = record.maxCostUsd;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function sendJson(response: ServerResponse, statusCode: number, payload: unknown): void {
  response.statusCode = statusCode;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.end(JSON.stringify(payload));
}
