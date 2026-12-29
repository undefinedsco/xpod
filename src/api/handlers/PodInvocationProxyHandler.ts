import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { getLoggerFor } from 'global-logger-factory';
import { Parser as TurtleParser } from 'n3';
import { Parser as SparqlParser, type Update as SparqlUpdate } from 'sparqljs';
import type { ApiServer } from '../ApiServer';
import type { AuthenticatedRequest } from '../middleware/AuthMiddleware';
import type { AgentActorTokenContext, SolidAuthContext } from '../auth/AuthContext';
import type { PodAccessFetchProvider } from '../ai-gateway/pod/OwnerPodAccess';
import { isPodAccessFailure } from '../ai-gateway/pod/OwnerPodAccess';
import { normalizeVerifiedPodRoot } from '../ai-gateway/pod/PodBaseUrlResolver';
import type { StoreContext } from '../chatkit/store';
import { isTerminalRunStatus } from '../runs/RunExecutionBackend';
import { isDeviceOwnedRun, resolveDataResource, type RunRecordData, type RunStore } from '../runs/store';
import { assertCanonicalRunId, type RunProjectionScope } from '../runs/RunProjectionIdentity';
import {
  SUPERVISOR_CONTROL_RELATIVE_PATH, SUPERVISOR_REVIEWER_RELATIVE_PATH, supervisorInstance, type SupervisorActionKind, type SupervisorFence,
} from '../runs/SuperAgentControl';
import { parseLocalWorkerMessageRequest, workerMessageActionId } from '../runs/LocalWorkerMessageAdmission';
import { readBoundedJsonBody } from '../http/readBoundedJsonBody';
import { getThreadIdFromRef, isBaseRelativeThreadResourceId } from '../chatkit/types';
import { resolveTaskResource, type TaskRecordData, type TaskStore } from '../tasks/store';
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
  DEFAULT_POD_SPARQL_LIMIT,
  findForbiddenPodRelativePathReason,
  PodSparqlError,
  validateReadOnlyPodSparql,
} from '../runs/PodSparqlQuery';
import type { SuperAgentHost } from '../runs/SuperAgentHost';
import { isSwarmWorkerRole } from '../runs/SwarmTierPolicy';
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
export const MAX_LDP_READ_BYTES = 4 * 1024 * 1024;
export const MAX_SPARQL_RESPONSE_BYTES = 8 * 1024 * 1024;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 15_000;
const logger = getLoggerFor('PodInvocationProxyHandler');

const RESERVED_API_PREFIXES = [
  '/api',
  '/v1',
  '/provision',
  '/_matrix',
  '/service',
  '/.well-known',
  '/health',
  '/ready',
  '/auth/callback',
] as const;
const DISALLOWED_IRI_CHARS_PATTERN = /[\u0000-\u0020\u007f<>"{}|^`\\]/u;
const REPORT_RELATIVE_PATH_PATTERN = /^\.data\/(?:[a-zA-Z0-9._-]+\/)*reports\.ttl$/u;
const TASK_INDEX_RELATIVE_PATH = '.data/task/index.ttl';

const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const UDFS_NS = 'https://undefineds.co/ns#';
const DCTERMS_NS = 'http://purl.org/dc/terms/';
const SCHEMA_NS = 'http://schema.org/';

const UDFS_TASK_CLASS = `${UDFS_NS}Task`;
const UDFS_REPORT_CLASS = `${UDFS_NS}Report`;

const PRED = {
  title: `${DCTERMS_NS}title`,
  description: `${DCTERMS_NS}description`,
  abstract: `${DCTERMS_NS}abstract`,
  creator: `${DCTERMS_NS}creator`,
  about: `${SCHEMA_NS}about`,
  reviewedBy: `${SCHEMA_NS}reviewedBy`,
  instruction: `${UDFS_NS}instruction`,
  prompt: `${UDFS_NS}prompt`,
  workspace: `${UDFS_NS}workspace`,
  status: `${UDFS_NS}status`,
  assignedTo: `${UDFS_NS}assignedTo`,
  metadata: `${UDFS_NS}metadata`,
  task: `${UDFS_NS}task`,
  run: `${UDFS_NS}run`,
  outcome: `${UDFS_NS}outcome`,
  evidence: `${UDFS_NS}evidence`,
  reportKind: `${UDFS_NS}reportKind`,
} as const;

const RELAYED_LDP_RESPONSE_HEADERS = [
  'content-type',
  'etag',
  'last-modified',
  'link',
  'allow',
  'cache-control',
] as const;

export interface PodInvocationProxyHandlerOptions {
  superAgentHost: SuperAgentHost<StoreContext>;
  store: RunStore<StoreContext> & TaskStore<StoreContext>;
  podAccess: PodAccessFetchProvider;
  podBaseUrlResolver: (webId: string) => Promise<string | undefined>;
  workerMessageOrigin?(scope: RunProjectionScope): Promise<string | undefined>;
  resolveManagedOrchestration?(webId: string, podIri: string):
    Promise<Pick<PodInvocationProxyHandlerOptions, 'store' | 'superAgentHost'> | undefined>;
}

interface ParsedRdfTriple {
  subjectType: 'NamedNode' | 'BlankNode' | 'Variable';
  subject: string;
  predicateType: 'NamedNode' | 'Variable';
  predicate: string;
  objectType: 'NamedNode' | 'BlankNode' | 'Literal' | 'Variable';
  object: string;
  datatype?: string;
}

interface ParsedRdfMutation {
  inserts: ParsedRdfTriple[];
  deletes: ParsedRdfTriple[];
  isDeleteWhere: boolean;
}

class ProxyHttpError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  public constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ProxyHttpError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

/**
 * Registers the single unified scoped Solid Pod proxy for short-lived agent
 * invocation tokens (`xpod_inv_v1`).
 *
 * MUST be registered LAST in `routes.ts` after all API, product, and edition routes.
 */
export function registerPodInvocationProxyRoutes(
  server: ApiServer,
  options: PodInvocationProxyHandlerOptions,
): void {
  server.all('/*path', async (request, response) => {
    await handlePodInvocationRequest(request, response, options);
  }, {
    optionalAuth: true,
    excludePrefixes: [...RESERVED_API_PREFIXES],
  });
}

async function handlePodInvocationRequest(
  request: AuthenticatedRequest,
  response: ServerResponse,
  host: PodInvocationProxyHandlerOptions,
): Promise<void> {
  const rawPathname = extractRawPathname(request.url);

  // Guard 0: Non-interference with 404s for non-invocation callers and reserved API prefixes.
  if (
    request.auth?.type !== 'solid'
    || request.auth.internalInvocation !== true
    || !rawPathname
    || isReservedApiPathname(rawPathname)
  ) {
    sendJson(response, 404, { error: 'Not Found' });
    return;
  }

  const auth = request.auth;
  const method = (request.method ?? 'GET').toUpperCase();

  try {
    // Guard 1: Authoritative Tenant & Path Containment.
    const podBaseUrl = await resolveAuthoritativePodBaseUrl(auth, host.podBaseUrlResolver);
    const canonicalPathname = canonicalizePodRequestPathname(rawPathname);
    const podBasePath = new URL(podBaseUrl).pathname;
    const relativePath = extractContainedRelativePath(canonicalPathname, podBasePath);

    // Guard 2: Sensitive Path Physical Hard Block (ALL methods).
    assertNonSensitiveRelativePath(relativePath, method);

    // Guard 3: Token Revocation / Rotation Check (fail closed).
    const podFetch = await resolveAuthoritativePodFetch(auth, podBaseUrl, host.podAccess);
    const managed = auth.authorizedPodUrl
      ? await host.resolveManagedOrchestration?.(auth.webId, podBaseUrl) : undefined;
    const options = managed ? { ...host, ...managed } : host;

    // Operation A: Read-Only Subgraph SPARQL (`POST <pod>/<scope>/-/sparql`).
    if (method === 'POST' && (relativePath === '-/sparql' || relativePath.endsWith('/-/sparql'))) {
      await handleScopedSparqlQuery({
        request,
        response,
        auth,
        podBaseUrl,
        relativePath,
        podFetch,
      });
      return;
    }

    // Operation B: Read-Only Pod LDP (`GET` / `HEAD` `<pod>/<non-sensitive-path>`).
    if (method === 'GET' || method === 'HEAD') {
      await handleScopedLdpRead({
        request,
        response,
        auth,
        method,
        podBaseUrl,
        relativePath,
        podFetch,
      });
      return;
    }

    if (method === 'POST' && relativePath === SUPERVISOR_CONTROL_RELATIVE_PATH) {
      await handleScopedSupervisorControl({ request, response, auth, podBaseUrl, options });
      return;
    }
    if (method === 'POST' && relativePath === SUPERVISOR_REVIEWER_RELATIVE_PATH) {
      await handleScopedReviewer({ request, response, auth, podBaseUrl, options });
      return;
    }

    // Operation C: Scoped Control-Plane Task Mutation (`PATCH` / `PUT` `<pod>/.data/task/index.ttl`).
    if ((method === 'PATCH' || method === 'PUT') && relativePath === TASK_INDEX_RELATIVE_PATH) {
      await handleScopedTaskMutation({
        request,
        response,
        auth,
        podBaseUrl,
        options,
      });
      return;
    }

    // Operation D: Scoped Review Report Write (`PATCH` / `PUT` `<pod>/.data/.../reports.ttl`).
    if ((method === 'PATCH' || method === 'PUT') && REPORT_RELATIVE_PATH_PATTERN.test(relativePath)) {
      await handleScopedReportWrite({
        request,
        response,
        auth,
        podBaseUrl,
        relativePath,
        options,
      });
      return;
    }

    throw new ProxyHttpError(
      403,
      'FORBIDDEN',
      `Operation ${method} /${relativePath} is not permitted for agent invocation tokens`,
    );
  } catch (error) {
    handleProxyError(response, error);
  }
}

async function resolveAuthoritativePodBaseUrl(
  auth: SolidAuthContext,
  resolver: (webId: string) => Promise<string | undefined>,
): Promise<string> {
  if (typeof auth.authorizedPodUrl === 'string' && auth.authorizedPodUrl.trim().length > 0) {
    try {
      return normalizeVerifiedPodRoot(auth.authorizedPodUrl);
    } catch {
      throw new ProxyHttpError(403, 'INVALID_AUTHORIZED_POD_URL', 'Invocation token authorizedPodUrl is invalid');
    }
  }
  let resolved: string | undefined;
  try {
    resolved = await resolver(auth.webId);
  } catch (error) {
    throw new ProxyHttpError(
      502,
      'POD_RESOLUTION_FAILED',
      error instanceof Error ? error.message : String(error),
    );
  }
  const trimmed = resolved?.trim();
  if (!trimmed) {
    throw new ProxyHttpError(404, 'POD_NOT_FOUND', `Unable to resolve Pod base URL for ${auth.webId}`);
  }
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

function extractRawPathname(rawUrl: string | undefined): string | undefined {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/')) {
    return undefined;
  }
  const beforeQuery = rawUrl.split('?', 1)[0];
  if (!beforeQuery || beforeQuery.includes('#')) {
    return undefined;
  }
  return beforeQuery;
}

function matchesReservedApiPrefix(candidate: string): boolean {
  const lower = candidate.toLowerCase();
  return RESERVED_API_PREFIXES.some((prefix) => lower === prefix || lower.startsWith(`${prefix}/`));
}

function isReservedApiPathname(pathname: string): boolean {
  if (matchesReservedApiPrefix(pathname)) {
    return true;
  }
  try {
    const decodedOnce = decodeURIComponent(pathname);
    if (matchesReservedApiPrefix(decodedOnce)) {
      return true;
    }
    try {
      const decodedTwice = decodeURIComponent(decodedOnce);
      if (matchesReservedApiPrefix(decodedTwice)) {
        return true;
      }
    } catch {
      // Ignore secondary decode errors.
    }
  } catch {
    // Malformed percent-encoding will be rejected downstream if not reserved.
  }
  return false;
}

function canonicalizePodRequestPathname(rawPathname: string): string {
  if (
    !rawPathname.startsWith('/')
    || rawPathname.startsWith('//')
    || rawPathname.includes('//')
    || rawPathname.includes('\\')
    || /[\u0000-\u001f\u007f]/u.test(rawPathname)
  ) {
    throw new ProxyHttpError(403, 'FORBIDDEN', 'Malformed or unsafe Pod request path');
  }
  if (/^\/[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(rawPathname)) {
    throw new ProxyHttpError(403, 'FORBIDDEN', 'Scheme injection in Pod request path is forbidden');
  }
  if (/%(?:2e|2f|5c|25|00|[01][0-9a-f]|7f)/iu.test(rawPathname)) {
    throw new ProxyHttpError(403, 'FORBIDDEN', 'Percent-encoded traversal or separator is forbidden');
  }
  if (rawPathname.split('/').some((seg) => seg === '.' || seg === '..')) {
    throw new ProxyHttpError(403, 'FORBIDDEN', 'Dot segments in Pod request path are forbidden');
  }

  let decodedOnce: string;
  try {
    decodedOnce = decodeURIComponent(rawPathname);
  } catch {
    throw new ProxyHttpError(403, 'FORBIDDEN', 'Malformed percent-encoding in Pod request path');
  }
  if (
    !decodedOnce.startsWith('/')
    || decodedOnce.includes('//')
    || decodedOnce.includes('\\')
    || /[\u0000-\u001f\u007f]/u.test(decodedOnce)
    || decodedOnce.split('/').some((seg) => seg === '.' || seg === '..')
  ) {
    throw new ProxyHttpError(403, 'FORBIDDEN', 'Unsafe decoded Pod request path');
  }

  // Multi-pass decode check to catch any nested encoding bypass.
  let decodedTwice: string;
  try {
    decodedTwice = decodeURIComponent(decodedOnce);
  } catch {
    decodedTwice = decodedOnce;
  }
  if (
    decodedTwice.includes('//')
    || decodedTwice.includes('\\')
    || /[\u0000-\u001f\u007f]/u.test(decodedTwice)
    || decodedTwice.split('/').some((seg) => seg === '.' || seg === '..')
  ) {
    throw new ProxyHttpError(403, 'FORBIDDEN', 'Multi-pass decoded Pod request path is unsafe');
  }

  return rawPathname;
}

function extractContainedRelativePath(canonicalPathname: string, podBasePath: string): string {
  const normalizedBasePath = podBasePath.endsWith('/') ? podBasePath : `${podBasePath}/`;
  const podBaseNoTrailing = normalizedBasePath.length > 1
    ? normalizedBasePath.slice(0, -1)
    : '/';

  if (canonicalPathname === podBaseNoTrailing || canonicalPathname === normalizedBasePath) {
    throw new ProxyHttpError(403, 'FORBIDDEN_PATH', 'Bare Pod root access is forbidden');
  }
  if (!canonicalPathname.startsWith(normalizedBasePath)) {
    throw new ProxyHttpError(
      403,
      'FORBIDDEN',
      'Request path is outside the authenticated Pod boundary',
    );
  }
  const relativePath = canonicalPathname.slice(normalizedBasePath.length);
  if (!relativePath) {
    throw new ProxyHttpError(403, 'FORBIDDEN_PATH', 'Bare Pod root access is forbidden');
  }
  return relativePath;
}

function assertNonSensitiveRelativePath(relativePath: string, method: string): void {
  if (relativePath === '-/sparql') {
    throw new ProxyHttpError(
      403,
      'FORBIDDEN_PATH',
      'Bare Pod root SPARQL endpoint is forbidden; specify a non-sensitive container scope',
    );
  }

  const pathToCheck = method === 'POST' && relativePath.endsWith('/-/sparql')
    ? relativePath.slice(0, -'-/sparql'.length)
    : relativePath;

  const reason = findForbiddenPodRelativePathReason(pathToCheck);
  if (reason) {
    throw new ProxyHttpError(403, 'FORBIDDEN_PATH', reason);
  }
}

async function resolveAuthoritativePodFetch(
  auth: SolidAuthContext,
  podBaseUrl: string,
  podAccess: PodAccessFetchProvider,
): Promise<typeof fetch> {
  let podFetch: typeof fetch | undefined;
  try {
    podFetch = await podAccess.getPodFetch(auth.webId, {
      auth,
      podBaseUrl,
      ...(auth.taskCredential ? { taskCredential: auth.taskCredential } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isPodAccessFailure(message) || /unavailable or revoked|inactive or expired/iu.test(message)) {
      throw new ProxyHttpError(401, 'POD_ACCESS_UNAVAILABLE', 'Pod credential is unavailable, revoked, or rotated');
    }
    throw error;
  }
  if (!podFetch) {
    throw new ProxyHttpError(401, 'POD_ACCESS_UNAVAILABLE', 'Pod credential is unavailable, revoked, or rotated');
  }
  return podFetch;
}

async function handleScopedSparqlQuery(input: {
  request: AuthenticatedRequest;
  response: ServerResponse;
  auth: SolidAuthContext;
  podBaseUrl: string;
  relativePath: string;
  podFetch: typeof fetch;
}): Promise<void> {
  const { request, response, auth, podBaseUrl, relativePath, podFetch } = input;
  if (!auth.scopes?.includes('sparql:read')) {
    throw new ProxyHttpError(403, 'FORBIDDEN', 'Missing required sparql:read scope');
  }

  const contentType = (request.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase();
  if (contentType && contentType !== 'application/sparql-query' && contentType !== 'text/plain') {
    throw new ProxyHttpError(
      415,
      'UNSUPPORTED_MEDIA_TYPE',
      'SPARQL queries must use Content-Type: application/sparql-query or text/plain',
    );
  }

  const rawQuery = await readBodyText(request);
  const rawScope = relativePath.slice(0, -'-/sparql'.length);
  const validated = validateReadOnlyPodSparql(rawQuery, rawScope);

  const upstreamUrl = new URL(`${validated.scope}-/sparql`, podBaseUrl).toString();
  const accept = resolveSafeSparqlAccept(request.headers.accept);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_UPSTREAM_TIMEOUT_MS);

  let upstream: Response;
  let responseBuffer: Buffer;
  try {
    upstream = await podFetch(upstreamUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/sparql-query',
        accept,
      },
      body: validated.query,
      redirect: 'manual',
      signal: controller.signal,
    });
    assertNoUpstreamRedirect(upstream, controller);
    if (!upstream.ok) {
      const detail = (await readBoundedErrorDetail(upstream, controller)).trim().slice(0, 500);
      const statusCode = upstream.status === 400 || upstream.status === 401 || upstream.status === 403 || upstream.status === 404
        ? upstream.status
        : 502;
      throw new ProxyHttpError(
        statusCode,
        'UPSTREAM_ERROR',
        `Pod SPARQL endpoint returned HTTP ${upstream.status}${detail ? `: ${detail}` : ''}`,
      );
    }
    responseBuffer = await readBoundedResponseBuffer(
      upstream,
      MAX_SPARQL_RESPONSE_BYTES,
      controller,
      () => new ProxyHttpError(
        502,
        'UPSTREAM_RESPONSE_TOO_LARGE',
        `Pod SPARQL response exceeds maximum size of ${MAX_SPARQL_RESPONSE_BYTES} bytes`,
      ),
    );
  } catch (error) {
    if (error instanceof ProxyHttpError) {
      throw error;
    }
    if (controller.signal.aborted) {
      throw new ProxyHttpError(504, 'UPSTREAM_TIMEOUT', `Pod SPARQL query timed out after ${DEFAULT_UPSTREAM_TIMEOUT_MS}ms`);
    }
    const msg = error instanceof Error ? error.message : String(error);
    if (isPodAccessFailure(msg)) {
      throw new ProxyHttpError(401, 'POD_ACCESS_UNAVAILABLE', 'Pod credential is unavailable, revoked, or rotated');
    }
    throw new ProxyHttpError(502, 'UPSTREAM_ERROR', `Pod SPARQL request failed: ${msg}`);
  } finally {
    clearTimeout(timer);
  }

  let payload: {
    head?: { vars?: string[] };
    results?: { bindings?: Array<Record<string, { type?: string; value?: string; datatype?: string; 'xml:lang'?: string }>> };
    boolean?: boolean;
  };
  try {
    payload = JSON.parse(responseBuffer.toString('utf8')) as typeof payload;
  } catch (error) {
    throw new ProxyHttpError(
      502,
      'UPSTREAM_ERROR',
      `Pod SPARQL endpoint returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let responsePayload: Record<string, unknown>;
  let truncated = false;
  let rowCount = 0;

  if (validated.queryType === 'ASK') {
    responsePayload = {
      head: payload.head ?? {},
      boolean: Boolean(payload.boolean),
    };
  } else {
    const rawBindings = Array.isArray(payload.results?.bindings) ? payload.results!.bindings! : [];
    const limit = validated.limit ?? DEFAULT_POD_SPARQL_LIMIT;
    const bounded = rawBindings.slice(0, limit);
    truncated = rawBindings.length >= limit;
    rowCount = bounded.length;
    const vars = Array.isArray(payload.head?.vars)
      ? payload.head!.vars!
      : Array.from(new Set(bounded.flatMap((binding) => (binding && typeof binding === 'object' ? Object.keys(binding) : []))));
    responsePayload = {
      head: { vars },
      results: { bindings: bounded },
    };
  }

  logger.info(`[PodInvocationProxy] ${JSON.stringify({
    operation: 'sparql_read',
    actorRole: auth.actor?.agentRole,
    actorId: auth.actor?.agentId,
    scope: validated.scope,
    queryType: validated.queryType,
    ...(validated.queryType === 'SELECT' ? { rowCount, truncated } : { boolean: Boolean(payload.boolean) }),
  })}`);

  response.statusCode = 200;
  response.setHeader('Content-Type', 'application/sparql-results+json; charset=utf-8');
  response.setHeader('X-Xpod-Sparql-Scope', validated.scope);
  if (truncated) {
    response.setHeader('X-Xpod-Sparql-Truncated', 'true');
  }
  response.end(JSON.stringify(responsePayload));
}

async function handleScopedLdpRead(input: {
  request: AuthenticatedRequest;
  response: ServerResponse;
  auth: SolidAuthContext;
  method: 'GET' | 'HEAD';
  podBaseUrl: string;
  relativePath: string;
  podFetch: typeof fetch;
}): Promise<void> {
  const { request, response, auth, method, podBaseUrl, relativePath, podFetch } = input;
  if (!auth.scopes?.includes('sparql:read')) {
    throw new ProxyHttpError(403, 'FORBIDDEN', 'Missing required sparql:read scope');
  }

  const upstreamUrl = new URL(relativePath, podBaseUrl).toString();
  const forwardHeaders: Record<string, string> = {};
  for (const headerName of ['accept', 'if-none-match', 'if-modified-since'] as const) {
    const value = request.headers[headerName];
    if (typeof value === 'string' && value.trim().length > 0) {
      forwardHeaders[headerName] = value.trim();
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_UPSTREAM_TIMEOUT_MS);

  let upstream: Response;
  let bodyBuffer: Buffer | undefined;
  try {
    upstream = await podFetch(upstreamUrl, {
      method,
      headers: forwardHeaders,
      redirect: 'manual',
      signal: controller.signal,
    });
    assertNoUpstreamRedirect(upstream, controller);
    if (method !== 'HEAD' && upstream.status !== 204 && upstream.status !== 304) {
      bodyBuffer = await readBoundedResponseBuffer(
        upstream,
        MAX_LDP_READ_BYTES,
        controller,
        () => new ProxyHttpError(
          413,
          'PAYLOAD_TOO_LARGE',
          `Pod LDP resource exceeds maximum read size of ${MAX_LDP_READ_BYTES} bytes`,
        ),
      );
    }
  } catch (error) {
    if (error instanceof ProxyHttpError) {
      throw error;
    }
    if (controller.signal.aborted) {
      throw new ProxyHttpError(504, 'UPSTREAM_TIMEOUT', `Pod LDP read timed out after ${DEFAULT_UPSTREAM_TIMEOUT_MS}ms`);
    }
    const msg = error instanceof Error ? error.message : String(error);
    if (isPodAccessFailure(msg)) {
      throw new ProxyHttpError(401, 'POD_ACCESS_UNAVAILABLE', 'Pod credential is unavailable, revoked, or rotated');
    }
    throw new ProxyHttpError(502, 'UPSTREAM_ERROR', `Pod LDP read failed: ${msg}`);
  } finally {
    clearTimeout(timer);
  }

  logger.info(`[PodInvocationProxy] ${JSON.stringify({
    operation: 'ldp_read',
    method,
    actorRole: auth.actor?.agentRole,
    actorId: auth.actor?.agentId,
    relativePath,
    status: upstream.status,
  })}`);

  response.statusCode = upstream.status;
  for (const headerName of RELAYED_LDP_RESPONSE_HEADERS) {
    const value = upstream.headers.get(headerName);
    if (value !== null) {
      response.setHeader(headerName, value);
    }
  }

  if (method === 'HEAD' || upstream.status === 204 || upstream.status === 304 || !bodyBuffer) {
    response.end();
    return;
  }

  response.setHeader('Content-Length', String(bodyBuffer.byteLength));
  response.end(bodyBuffer);
}

type SupervisorActorScope = { taskId: string; threadId: string };

function digestString(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function supervisorThreadId(value: string, podBaseUrl: string): string | undefined {
  const relative = getThreadIdFromRef({ thread_id: value });
  if (!isBaseRelativeThreadResourceId(relative)) return undefined;
  if (value === relative || value === resolveDataResource(podBaseUrl, relative)) return relative;
  return undefined;
}

function supervisorRunScope(run: RunRecordData, podBaseUrl: string): SupervisorActorScope | undefined {
  if (!run.task) return undefined;
  const threadId = supervisorThreadId(run.thread, podBaseUrl);
  if (!threadId) return undefined;
  try {
    const taskId = resolveTaskResource(podBaseUrl, run.task);
    return taskId.startsWith(`${podBaseUrl}.data/task/`) ? { taskId, threadId } : undefined;
  } catch {
    return undefined;
  }
}

async function loadCommittedControlRun(
  options: PodInvocationProxyHandlerOptions, runId: string, context: StoreContext, active = true,
): Promise<RunRecordData> {
  try {
    assertCanonicalRunId(runId);
    const run = await options.store.loadCommittedRun?.(runId, context);
    if (run?.id === runId && (!active || (run.status === 'running' && !run.cancelRequestedAt))) return run;
  } catch (error) {
    rethrowIfPodAuthError(error);
  }
  throw new ProxyHttpError(403, 'INACTIVE_ACTOR_RUN', 'An eligible committed Run is required');
}

function assertSignedControlScope(actor: AgentActorTokenContext, scope: SupervisorActorScope, podBaseUrl: string): void {
  try {
    if (supervisorThreadId(actor.threadId, podBaseUrl) === scope.threadId &&
        (!actor.taskId || resolveTaskResource(podBaseUrl, actor.taskId) === scope.taskId)) return;
  } catch {
    // A malformed signed reference cannot select a control scope.
  }
  throw new ProxyHttpError(403, 'SUPERVISOR_SCOPE_MISMATCH', 'Signed actor scope does not match its committed Run');
}

interface ScopedSupervisorHttpRequest {
  request: AuthenticatedRequest;
  response: ServerResponse;
  auth: SolidAuthContext;
  podBaseUrl: string;
  options: PodInvocationProxyHandlerOptions;
}

async function readSupervisorPayload(request: AuthenticatedRequest): Promise<Record<string, unknown>> {
  const body = await readBoundedJsonBody(request, { limitBytes: 48 * 1024 });
  if (!body.ok) throw new ProxyHttpError(body.status, 'INVALID_ARGUMENT', body.error);
  if (!body.value || typeof body.value !== 'object' || Array.isArray(body.value)) {
    throw new ProxyHttpError(400, 'INVALID_ARGUMENT', 'Invalid SuperAgent control request');
  }
  return body.value as Record<string, unknown>;
}

function readWorkerMessage(payload: Record<string, unknown>) {
  const runId = nonEmptyString(payload.runId);
  const messageId = nonEmptyString(payload.messageId);
  const text = typeof payload.text === 'string' ? payload.text : '';
  if (!runId || !messageId || !/^[A-Za-z0-9_-]{1,128}$/.test(messageId) ||
      !text.trim() || Buffer.byteLength(text, 'utf8') > 4096) {
    throw new ProxyHttpError(400, 'INVALID_ARGUMENT', 'A target Run, message ID and message text are required');
  }
  return { runId, messageId, text };
}

async function admitScopedWorkerMessage(input: ScopedSupervisorHttpRequest, payload: Record<string, unknown>,
  context: StoreContext, scope: SupervisorActorScope, from: SupervisorFence, reviewerRunId?: string,
): Promise<void> {
  const { options, response, auth, podBaseUrl } = input;
  const message = readWorkerMessage(payload);
  const binding = {
    parentTaskId: scope.taskId, parentThreadId: scope.threadId, from, reviewerRunId, senderRunId: auth.actor?.runId,
  };
  const capabilityDigest = payload.capabilityDigest;
  if (capabilityDigest === undefined) {
    const delivery = await options.superAgentHost.admitWorkerMessage({ ...binding, ...message }, context);
    sendJson(response, 200, { delivery });
    return;
  }
  if (typeof capabilityDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(capabilityDigest)) {
    throw new ProxyHttpError(400, 'INVALID_ARGUMENT', 'Invalid Worker message capability digest');
  }
  const target = await loadScopedWorker(options, message.runId, podBaseUrl, context);
  if (!sameSupervisorScope(scope, target.parent)) {
    throw new ProxyHttpError(403, 'SUPERVISOR_SCOPE_MISMATCH', 'The Worker Run is outside the parent scope');
  }
  const deviceId = target.run.executionDeviceId;
  requireAcceptedWorker(target.run);
  const origin = await options.workerMessageOrigin?.({ webId: auth.webId, podIri: podBaseUrl, deviceId: deviceId! });
  if (!origin) throw new ProxyHttpError(409, 'WORKER_DEVICE_UNAVAILABLE', 'The Worker has no verified device route');
  const delivery = await options.superAgentHost.admitWorkerMessage({ ...binding, ...message, capabilityDigest }, context);
  if (delivery.targetDeviceId !== deviceId || delivery.attemptId !== target.run.executionAttemptId) {
    throw new ProxyHttpError(409, 'WORKER_BINDING_CHANGED', 'The Worker execution binding changed during admission');
  }
  sendJson(response, 200, { delivery, route: { origin, webId: auth.webId, podIri: podBaseUrl } });
}

/** Derive the parent edge of an exact committed Worker or reviewer Run. */
async function loadScopedWorker(options: PodInvocationProxyHandlerOptions, runId: string,
  podBaseUrl: string, context: StoreContext, active = true,
): Promise<{ run: RunRecordData; worker: SupervisorActorScope; parent: SupervisorActorScope; agentId?: string }> {
  const run = await loadCommittedControlRun(options, runId, context, active);
  const worker = supervisorRunScope(run, podBaseUrl);
  if (worker) {
    try {
      const task = await options.store.loadCommittedTask?.(worker.taskId, context);
      const taskRef = nonEmptyString(task?.metadata?.parentTaskId);
      const threadRef = nonEmptyString(task?.metadata?.parentThreadId);
      const threadId = threadRef && supervisorThreadId(threadRef, podBaseUrl);
      const taskId = taskRef && resolveTaskResource(podBaseUrl, taskRef);
      if (task?.metadata?.agentRole === 'worker' &&
          (run.metadata?.agentRole === undefined || run.metadata.agentRole === 'worker') &&
          threadId && taskId?.startsWith(`${podBaseUrl}.data/task/`)) {
        const agentId = nonEmptyString(task.metadata.agentId);
        if (run.metadata?.agentId === undefined || run.metadata.agentId === agentId) {
          return { run, worker, parent: { taskId, threadId }, agentId };
        }
      }
    } catch (error) {
      rethrowIfPodAuthError(error);
    }
  }
  throw new ProxyHttpError(403, 'SUPERVISOR_SCOPE_MISMATCH', 'Worker Run is outside the managed parent scope');
}

function sameSupervisorScope(left: SupervisorActorScope, right: SupervisorActorScope): boolean {
  return left.taskId === right.taskId && left.threadId === right.threadId;
}

/**
 * A woken review Task may read and review only the exact Worker that woke it.
 *
 * Both committed Tasks must agree on their parent, while the review Task's
 * `reverseWake` must name that Worker (and, when supplied, its exact Run).
 */
async function isWakingWorker(
  options: PodInvocationProxyHandlerOptions,
  scope: SupervisorActorScope,
  agentId: string,
  workerTaskId: string,
  podBaseUrl: string,
  context: StoreContext,
  workerRunId?: string,
): Promise<boolean> {
  try {
    const workerTaskResolved = resolveTaskResource(podBaseUrl, workerTaskId);
    if (!workerTaskResolved.startsWith(`${podBaseUrl}.data/task/`)) return false;
    const loadCommittedTask = options.store.loadCommittedTask;
    if (!loadCommittedTask) return false;
    const scopeTask = await loadCommittedTask.call(options.store, scope.taskId, context);
    if (!scopeTask || scopeTask.metadata?.agentRole !== 'superagent' ||
        nonEmptyString(scopeTask.metadata?.agentId) !== agentId) return false;
    const reverseWake = scopeTask.metadata?.reverseWake;
    if (!reverseWake || typeof reverseWake !== 'object' || Array.isArray(reverseWake)) return false;
    const wake = reverseWake as Record<string, unknown>;
    const sourceTaskRef = nonEmptyString(wake.sourceTaskId);
    if (!sourceTaskRef) return false;
    const sourceTaskResolved = resolveTaskResource(podBaseUrl, sourceTaskRef);
    if (sourceTaskResolved !== workerTaskResolved) return false;
    if (workerRunId !== undefined && wake.sourceRunId !== workerRunId) return false;
    const workerTask = await loadCommittedTask.call(options.store, workerTaskId, context);
    if (!workerTask || workerTask.metadata?.agentRole !== 'worker') return false;
    const scopeParentRef = nonEmptyString(scopeTask.metadata?.parentTaskId);
    const workerParentRef = nonEmptyString(workerTask.metadata?.parentTaskId);
    if (!scopeParentRef || !workerParentRef) return false;
    const scopeParent = resolveTaskResource(podBaseUrl, scopeParentRef);
    const workerParent = resolveTaskResource(podBaseUrl, workerParentRef);
    return scopeParent.startsWith(`${podBaseUrl}.data/task/`) && scopeParent === workerParent;
  } catch (error) {
    rethrowIfPodAuthError(error);
    return false;
  }
}

function requireAcceptedWorker(run: RunRecordData): void {
  if (run.deliveryState !== 'accepted' || !run.executionDeviceId || !run.executionAttemptId) {
    throw new ProxyHttpError(409, 'WORKER_NOT_ACCEPTED', 'Worker Run has no accepted execution binding');
  }
}

/**
 * The Agent identity an exact committed Run executes as.
 *
 * An in-process Run stores its own identity. A Run accepted by a device is
 * projected without one, so only its committed Task, written by the host that
 * placed it, can name the role. Neither the token nor the request supplies it.
 */
async function committedRunAgent(
  options: PodInvocationProxyHandlerOptions, run: RunRecordData, podBaseUrl: string, context: StoreContext,
): Promise<{ agentRole?: unknown; agentId?: unknown }> {
  const { agentRole, agentId } = run.metadata ?? {};
  if (agentRole !== undefined || agentId !== undefined || run.deliveryState !== 'accepted') return { agentRole, agentId };
  const scope = supervisorRunScope(run, podBaseUrl);
  if (!scope) return {};
  try {
    const task = await options.store.loadCommittedTask?.(scope.taskId, context);
    const role = task?.metadata?.agentRole;
    return { agentRole: role, agentId: nonEmptyString(task?.metadata?.agentId) ?? (role === 'superagent' ? role : undefined) };
  } catch (error) {
    rethrowIfPodAuthError(error);
    return {};
  }
}

async function isCommittedSuperAgentRun(
  options: PodInvocationProxyHandlerOptions, run: RunRecordData, agentId: string, podBaseUrl: string, context: StoreContext,
): Promise<boolean> {
  const agent = await committedRunAgent(options, run, podBaseUrl, context);
  return agent.agentRole === 'superagent' && agent.agentId === agentId;
}

function controllerRouteForRun(run: RunRecordData) {
  const runner = nonEmptyString(run.runner);
  const executionDeviceId = nonEmptyString(run.executionDeviceId);
  return runner || executionDeviceId
    ? { ...(runner ? { runner } : {}), ...(executionDeviceId ? { executionDeviceId } : {}) }
    : undefined;
}

function expectedSupervisorGeneration(payload: Record<string, unknown>): number {
  const generation = payload.expectedGeneration;
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) {
    throw new ProxyHttpError(400, 'INVALID_ARGUMENT', 'An exact ownership generation is required');
  }
  return generation;
}

/** Read the full scope, including terminal children and Tasks that have not yet produced a Run. */
async function readRecoveryChildren(
  options: PodInvocationProxyHandlerOptions, context: StoreContext, scope: SupervisorActorScope, podBaseUrl: string,
) {
  const [tasks, runs] = await Promise.all([options.store.listTasks({}, context), options.store.listRuns({}, context)]);
  const latest = new Map<string, RunRecordData>();
  for (const run of runs) {
    if (!run.task) continue;
    const key = resolveTaskResource(podBaseUrl, run.task);
    const last = latest.get(key);
    if (!last || run.createdAt > last.createdAt || (run.createdAt === last.createdAt && run.id > last.id)) latest.set(key, run);
  }
  const children = [];
  for (const task of tasks) {
    if (task.authBinding?.webId && task.authBinding.webId !== context.userId) continue;
    const parent = nonEmptyString(task.metadata?.parentTaskId);
    const thread = nonEmptyString(task.metadata?.parentThreadId);
    if (!parent || !thread || resolveTaskResource(podBaseUrl, parent) !== scope.taskId ||
        supervisorThreadId(thread, podBaseUrl) !== scope.threadId) continue;
    const run = latest.get(resolveTaskResource(podBaseUrl, task.id));
    children.push({
      taskId: task.id, status: task.status, updatedAt: task.updatedAt,
      ...(run && {
        runId: run.id, runStatus: run.status, runUpdatedAt: run.updatedAt,
        deviceId: run.executionDeviceId, attemptId: run.executionAttemptId,
      }),
    });
  }
  return children.sort((left, right) => left.taskId < right.taskId ? -1 : left.taskId === right.taskId ? 0 : 1);
}

async function handleScopedSupervisorControl(input: ScopedSupervisorHttpRequest): Promise<void> {
  const { request, response, auth, podBaseUrl, options } = input;
  const actor = requireSuperAgentOrchestrationActor(auth);
  response.setHeader('Cache-Control', 'no-store');
  const payload = await readSupervisorPayload(request);
  const context = buildStoreContext(auth);
  const run = await loadCommittedControlRun(options, actor.runId, context);
  if (!await isCommittedSuperAgentRun(options, run, actor.agentId, podBaseUrl, context)) {
    throw new ProxyHttpError(403, 'SUPERVISOR_SCOPE_MISMATCH', 'Signed Agent identity does not match its committed Run');
  }
  const scope = supervisorRunScope(run, podBaseUrl);
  if (!scope) throw new ProxyHttpError(403, 'SUPERVISOR_SCOPE_MISMATCH', 'SuperAgent Run has no exact Task and Thread');
  assertSignedControlScope(actor, scope, podBaseUrl);
  const instanceId = supervisorInstance(run.id);
  const apply = (operation: Parameters<SuperAgentHost<StoreContext>['applyControllerOperation']>[0]['operation']) =>
    options.superAgentHost.applyControllerOperation({ ...scope, operation }, context);

  if (payload.operation === 'status' || payload.operation === 'claim' ||
      payload.operation === 'renew' || payload.operation === 'recover-legacy') {
    const route = controllerRouteForRun(run);
    const write = payload.operation === 'claim' || payload.operation === 'recover-legacy';
    if (write) {
      const task = await options.store.loadCommittedTask?.(scope.taskId, context);
      // Scheduled Tasks can predate role metadata. Their committed in-process
      // Run is the identity checked above. Honor every explicit Task role.
      const role = task?.metadata?.agentRole;
      if (!task || (role !== undefined && (role !== 'superagent' ||
          (nonEmptyString(task.metadata?.agentId) ?? 'superagent') !== actor.agentId))) {
        throw new ProxyHttpError(403, 'SUPERVISOR_SCOPE_MISMATCH', 'Control requires the parent Task identity');
      }
    }
    const previous = payload.previousInstanceId;
    if (payload.operation === 'recover-legacy' &&
        (typeof previous !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(previous))) {
      throw new ProxyHttpError(400, 'INVALID_ARGUMENT', 'Legacy recovery requires the previous controller');
    }
    const result = await apply(payload.operation === 'renew'
      ? { type: 'renew', from: { instanceId, generation: expectedSupervisorGeneration(payload) } }
      : payload.operation === 'recover-legacy'
        ? { type: 'recover-legacy', from: { instanceId: previous as string, generation: expectedSupervisorGeneration(payload) },
            instanceId, ...(route ? { route } : {}) }
        : payload.operation === 'claim' ? { type: 'claim', instanceId, ...(route ? { route } : {}) } : { type: 'read' });
    sendJson(response, result.status === 'refused' ? 409 : 200, { ...result, instanceId });
    return;
  }
  const ownership = await apply({ type: 'read' });
  const current = ownership.current;
  if (ownership.status !== 'current' || ownership.expired || !current || current.instanceId !== instanceId) {
    throw new ProxyHttpError(409, 'STALE_SUPERVISOR', 'This SuperAgent Run does not hold the current ownership generation');
  }
  if (payload.operation === 'recovery' || payload.operation === 'resume') {
    const journal = await apply({ type: 'read-recovery', from: current });
    if (journal.status !== 'current' || !journal.journalDigest || !journal.pendingActions) {
      throw new ProxyHttpError(409, 'STALE_SUPERVISOR', 'No takeover is awaiting reconciliation');
    }
    const children = await readRecoveryChildren(options, context, scope, podBaseUrl);
    const snapshotDigest = digestString(JSON.stringify([scope, current, journal.journalDigest, children]));
    if (payload.operation === 'recovery') {
      sendJson(response, 200, {
        status: 'current', instanceId, current, recoveryPending: true,
        children, pendingActions: journal.pendingActions, snapshotDigest,
      });
      return;
    }
    // Re-read the child set above and compare the journal again in the CAS.
    // Worker leases remain independent; only the controller gate is opened.
    if (expectedSupervisorGeneration(payload) !== current.generation || payload.snapshotDigest !== snapshotDigest) {
      throw new ProxyHttpError(409, 'STALE_RECOVERY', 'Read the current children and unfinished actions again');
    }
    const result = await apply({ type: 'reconcile', from: current, journalDigest: journal.journalDigest });
    sendJson(response, result.status === 'refused' ? 409 : 200, { ...result, instanceId });
    return;
  }
  if (ownership.recoveryPending) {
    throw new ProxyHttpError(409, 'RECOVERY_PENDING', 'Read and acknowledge the current recovery snapshot first');
  }
  if (payload.operation === 'handoff') {
    const targetRunId = nonEmptyString(payload.targetRunId);
    const operationId = nonEmptyString(payload.operationId);
    if (!targetRunId || !operationId || !/^[A-Za-z0-9_-]{1,128}$/.test(operationId)) {
      throw new ProxyHttpError(400, 'INVALID_ARGUMENT', 'Handoff requires a target Run and an operation ID');
    }
    const target = await loadCommittedControlRun(options, targetRunId, context);
    const targetScope = supervisorRunScope(target, podBaseUrl);
    if (target.id === run.id || !await isCommittedSuperAgentRun(options, target, actor.agentId, podBaseUrl, context) ||
        targetScope?.taskId !== scope.taskId || targetScope.threadId !== scope.threadId) {
      throw new ProxyHttpError(403, 'SUPERVISOR_SCOPE_MISMATCH', 'Target Run must match the logical SuperAgent, Task and Thread');
    }
    const targetRoute = controllerRouteForRun(target);
    const result = await apply({
      type: 'handoff', from: current, to: supervisorInstance(target.id), operationId,
      ...(targetRoute ? { route: targetRoute } : {}),
    });
    sendJson(response, result.status === 'refused' ? 409 : 200, result);
    return;
  }
  if (payload.operation === 'workers') {
    const listed = await options.superAgentHost.listTasks({ parentTaskId: scope.taskId, limit: 100, storeContext: context });
    const workers = [];
    for (const candidate of listed.tasks) {
      if (candidate.agentRole !== 'worker' || !candidate.latestRun) continue;
      try {
        const { run: workerRun, worker, parent, agentId } = await loadScopedWorker(
          options, candidate.latestRun.runId, podBaseUrl, context, false,
        );
        if (!sameSupervisorScope(scope, parent) ||
            workerRun.deliveryState !== 'accepted' || !workerRun.executionDeviceId || !workerRun.executionAttemptId) continue;
        workers.push({ taskId: worker.taskId, runId: workerRun.id, status: workerRun.status, agentId,
          deviceId: workerRun.executionDeviceId, attemptId: workerRun.executionAttemptId });
      } catch (error) {
        // A removed or unrelated child is not an eligible Worker of this parent.
        if (!(error instanceof ProxyHttpError) ||
            !['INACTIVE_ACTOR_RUN', 'SUPERVISOR_SCOPE_MISMATCH'].includes(error.code)) throw error;
      }
    }
    sendJson(response, 200, { workers });
    return;
  }
  if (payload.operation === 'worker-receipt') {
    const receiptRunId = nonEmptyString(payload.runId);
    const messageId = nonEmptyString(payload.messageId);
    const capabilityDigest = payload.capabilityDigest;
    if (!receiptRunId || !messageId || !/^[A-Za-z0-9_-]{1,128}$/u.test(messageId) ||
        typeof capabilityDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(capabilityDigest)) {
      throw new ProxyHttpError(400, 'INVALID_ARGUMENT', 'An exact Worker Run, message ID and receipt capability are required');
    }
    const worker = await loadScopedWorker(options, receiptRunId, podBaseUrl, context, false);
    if (!sameSupervisorScope(scope, worker.parent)) {
      throw new ProxyHttpError(403, 'SUPERVISOR_SCOPE_MISMATCH', 'The Worker Run is outside the parent scope');
    }
    requireAcceptedWorker(worker.run);
    const targetDeviceId = worker.run.executionDeviceId!;
    const origin = await options.workerMessageOrigin?.({ webId: auth.webId, podIri: podBaseUrl, deviceId: targetDeviceId });
    if (!origin) throw new ProxyHttpError(409, 'WORKER_DEVICE_UNAVAILABLE', 'The Worker has no verified device route');
    const target = { runId: worker.run.id, targetDeviceId, attemptId: worker.run.executionAttemptId!, messageId };
    const actionId = workerMessageActionId(target);
    const grant = await apply({ type: 'authorize-receipt', from: current, actionId, capabilityDigest });
    if (grant.status !== 'receipt-authorized') {
      throw new ProxyHttpError(409, 'WORKER_RECEIPT_UNAVAILABLE', 'The current SuperAgent cannot read this Worker receipt');
    }
    const delivery = parseLocalWorkerMessageRequest({
      ...target, operation: 'receipt', actionId, digest: grant.digest,
      parentTaskId: scope.taskId, parentThreadId: scope.threadId,
    });
    sendJson(response, 200, { delivery, messageStatus: grant.messageStatus, route: { origin, webId: auth.webId, podIri: podBaseUrl } });
    return;
  }
  if (payload.operation === 'worker-result') {
    const workerRunId = nonEmptyString(payload.runId);
    if (!workerRunId) throw new ProxyHttpError(400, 'INVALID_ARGUMENT', 'An exact Worker Run is required');
    const worker = await loadScopedWorker(options, workerRunId, podBaseUrl, context, false);
    const wokenWorker = !sameSupervisorScope(scope, worker.parent) &&
      await isWakingWorker(options, scope, actor.agentId, worker.worker.taskId, podBaseUrl, context, worker.run.id);
    if (!sameSupervisorScope(scope, worker.parent) && !wokenWorker) {
      throw new ProxyHttpError(403, 'SUPERVISOR_SCOPE_MISMATCH', 'The Worker Run is outside the parent scope');
    }
    requireAcceptedWorker(worker.run);
    const result = await options.superAgentHost.getTaskRunResult({
      taskId: worker.worker.taskId, runId: worker.run.id, storeContext: context,
    });
    if (result.latestRun?.runId !== worker.run.id) {
      throw new ProxyHttpError(409, 'WORKER_BINDING_CHANGED', 'The original Worker Run is unavailable');
    }
    if (!wokenWorker &&
        (result.latestRun.status === 'completed' || result.latestRun.status === 'failed' ||
          result.latestRun.status === 'cancelled')) {
      await apply({ type: 'prune-completed-messages', runId: worker.run.id }).catch(() => undefined);
    }
    sendJson(response, 200, { ...result, deviceId: worker.run.executionDeviceId, attemptId: worker.run.executionAttemptId });
    return;
  }
  if (payload.operation === 'grant-reviewer') {
    const reviewerRunId = nonEmptyString(payload.reviewerRunId);
    const runId = nonEmptyString(payload.runId);
    if (!reviewerRunId || !runId || reviewerRunId === runId) {
      throw new ProxyHttpError(400, 'INVALID_ARGUMENT', 'A reviewer Run and a distinct Worker Run are required');
    }
    const [reviewer, target] = await Promise.all([
      loadScopedWorker(options, reviewerRunId, podBaseUrl, context),
      loadScopedWorker(options, runId, podBaseUrl, context, false),
    ]);
    if (!sameSupervisorScope(scope, reviewer.parent) || !sameSupervisorScope(scope, target.parent)) {
      throw new ProxyHttpError(403, 'SUPERVISOR_SCOPE_MISMATCH', 'Both Runs must belong to the current parent scope');
    }
    const grantScope = { reviewer: digestString(reviewer.run.id), target: digestString(target.run.id) };
    const terminal = isTerminalRunStatus(target.run.status);
    if (!terminal) {
      if (target.run.status !== 'running' || target.run.cancelRequestedAt) {
        throw new ProxyHttpError(403, 'INACTIVE_ACTOR_RUN', 'The Worker is not available for messaging');
      }
      requireAcceptedWorker(target.run);
    } else if (reviewer.worker.taskId === target.worker.taskId) {
      throw new ProxyHttpError(409, 'REVIEW_CONFLICT', 'An independent reviewer must execute a different Task');
    }
    const proof = terminal ? await options.superAgentHost.readReviewEvidence(target.worker.taskId, target.run.id, context) : undefined;
    const result = await apply({
      type: 'grant-reviewer', from: current, scope: grantScope, ...(proof && { evidenceDigest: proof.snapshot.digest }),
    });
    sendJson(response, result.status === 'refused' ? 409 : 200, result);
    return;
  }
  if (payload.operation === 'admit-message') {
    await admitScopedWorkerMessage(input, payload, context, scope, current);
    return;
  }
  throw new ProxyHttpError(400, 'INVALID_ARGUMENT', 'Unknown SuperAgent control operation');
}

async function handleScopedReviewer(input: ScopedSupervisorHttpRequest): Promise<void> {
  const { request, response, auth, podBaseUrl, options } = input;
  const actor = auth.actor;
  if (actor?.agentRole !== 'worker' || !auth.scopes?.includes('inference:write')) {
    throw new ProxyHttpError(403, 'SUPERVISOR_SCOPE_MISMATCH', 'A signed reviewer Run is required');
  }
  response.setHeader('Cache-Control', 'no-store');
  const payload = await readSupervisorPayload(request);
  const runId = nonEmptyString(payload.runId);
  if (!runId || (payload.operation !== 'discover' && payload.operation !== 'admit-message' &&
      payload.operation !== 'inspect' && payload.operation !== 'opinion')) {
    throw new ProxyHttpError(400, 'INVALID_ARGUMENT', 'A reviewer operation and one Worker Run are required');
  }
  const context = buildStoreContext(auth);
  if (runId === actor.runId) {
    throw new ProxyHttpError(403, 'REVIEWER_GRANT_REQUIRED', 'A reviewer can only access a granted Worker Run');
  }
  const reviewer = await loadScopedWorker(options, actor.runId, podBaseUrl, context);
  assertSignedControlScope(actor, reviewer.worker, podBaseUrl);
  if (reviewer.agentId !== actor.agentId) {
    throw new ProxyHttpError(403, 'SUPERVISOR_SCOPE_MISMATCH', 'Signed reviewer identity does not match its committed Run');
  }
  if (payload.operation === 'inspect' || payload.operation === 'opinion') {
    const target = await loadScopedWorker(options, runId, podBaseUrl, context, false);
    if (!sameSupervisorScope(reviewer.parent, target.parent) || reviewer.worker.taskId === target.worker.taskId) {
      throw new ProxyHttpError(403, 'SUPERVISOR_SCOPE_MISMATCH', 'Independent review requires distinct sibling Workers');
    }
    const from = await options.superAgentHost.readControllerFence(reviewer.parent, context);
    if (!from) throw new ProxyHttpError(409, 'STALE_SUPERVISOR', 'The review has no current controller');
    const { snapshot, records } = await options.superAgentHost.readReviewEvidence(target.worker.taskId, target.run.id, context);
    const scope = { reviewer: digestString(reviewer.run.id), target: digestString(target.run.id) };
    const binding = { scope, from, evidenceDigest: snapshot.digest };
    const inspect = payload.operation === 'inspect';
    const verdict = payload.verdict;
    const summary = nonEmptyString(payload.summary);
    if (!inspect && (verdict !== 'approved' && verdict !== 'rejected' && verdict !== 'change_requested' ||
        !summary || Buffer.byteLength(summary, 'utf8') > 4096)) {
      throw new ProxyHttpError(400, 'INVALID_ARGUMENT', 'A review verdict and bounded summary are required');
    }
    if (!inspect && payload.evidenceDigest !== snapshot.digest) {
      throw new ProxyHttpError(409, 'REVIEW_CONFLICT', 'Read the current review evidence again');
    }
    const result = await options.superAgentHost.applyControllerOperation({
      ...reviewer.parent,
      operation: inspect ? { type: 'inspect-review', ...binding } : {
        type: 'record-opinion', ...binding, opinion: verdict as ReviewReportVerdict, summary: summary!,
      },
    }, context);
    if (result.status !== 'current' || !result.review) {
      throw new ProxyHttpError(409, 'REVIEW_CONFLICT', 'No current grant for this reviewer and evidence');
    }
    sendJson(response, 200, {
      ...result, runId, evidenceIds: snapshot.evidenceIds,
      ...(inspect && { evidence: records.map(({ id, summary, evidenceKind, outcome }) => ({ id, summary, evidenceKind, outcome })) }),
    });
    return;
  }
  const grant = await options.superAgentHost.applyControllerOperation({
    ...reviewer.parent,
    operation: { type: 'read-reviewer', scope: { reviewer: digestString(reviewer.run.id), target: digestString(runId) } },
  }, context);
  if (grant.status !== 'current' || !grant.current) {
    throw new ProxyHttpError(403, 'REVIEWER_GRANT_REQUIRED', 'The current SuperAgent has not granted access to this Worker Run');
  }
  if (payload.operation === 'admit-message') {
    await admitScopedWorkerMessage(input, payload, context, reviewer.parent, grant.current, reviewer.run.id);
    return;
  }
  const target = await loadScopedWorker(options, runId, podBaseUrl, context);
  if (!sameSupervisorScope(reviewer.parent, target.parent)) {
    throw new ProxyHttpError(403, 'SUPERVISOR_SCOPE_MISMATCH', 'Worker Run has left the granted parent scope');
  }
  requireAcceptedWorker(target.run);
  sendJson(response, 200, { runId: target.run.id, taskId: target.worker.taskId, status: target.run.status,
    deviceId: target.run.executionDeviceId, attemptId: target.run.executionAttemptId });
}

type AdmittedManagedAction = {
  scope: SupervisorActorScope;
  fence: SupervisorFence;
  actionId: string;
  action: SupervisorActionKind;
  digest: string;
};

interface ManagedMutation {
  options: PodInvocationProxyHandlerOptions; actor: AgentActorTokenContext;
  run?: RunRecordData; context: StoreContext; podBaseUrl: string;
  action: SupervisorActionKind; targetTaskId?: string; targetRunId?: string;
}

async function authorizeManagedMutation(input: ManagedMutation) {
  const { options, actor, run, context, podBaseUrl, action, targetTaskId, targetRunId } = input;
  const scope = run && supervisorRunScope(run, podBaseUrl);
  if (!scope) return undefined;
  const fence = await options.superAgentHost.readControllerFence(scope, context);
  if (!fence) {
    // A device-placed SuperAgent Run is told to claim control first; without a claim it
    // must not mutate the swarm through the unmanaged path. Other Runs stay unmanaged.
    if (isDeviceOwnedRun(run) && await isCommittedSuperAgentRun(options, run, actor.agentId, podBaseUrl, context)) {
      assertSignedControlScope(actor, scope, podBaseUrl);
      throw new ProxyHttpError(409, 'STALE_SUPERVISOR',
        'This SuperAgent Run has not claimed control; run `xpod superagent claim --json` first');
    }
    return undefined;
  }
  assertSignedControlScope(actor, scope, podBaseUrl);
  if (!run || fence.instanceId !== supervisorInstance(run.id)) {
    throw new ProxyHttpError(409, 'STALE_SUPERVISOR', 'The SuperAgent ownership generation has changed');
  }
  if (targetTaskId && !(action === 'review' && resolveTaskResource(podBaseUrl, targetTaskId) === scope.taskId)) {
    const target = await options.store.loadCommittedTask?.(targetTaskId, context);
    const parent = nonEmptyString(target?.metadata?.parentTaskId);
    const thread = nonEmptyString(target?.metadata?.parentThreadId);
    const parentScopeMatches = Boolean(parent && thread &&
      resolveTaskResource(podBaseUrl, parent) === scope.taskId &&
      supervisorThreadId(thread, podBaseUrl) === scope.threadId);
    if (!parentScopeMatches) {
      const dataPrefix = `${podBaseUrl}.data/`;
      const normalizedTargetRunId = targetRunId?.startsWith(dataPrefix)
        ? targetRunId.slice(dataPrefix.length)
        : targetRunId;
      const wokenReview = action === 'review' &&
        await isWakingWorker(options, scope, actor.agentId, targetTaskId, podBaseUrl, context, normalizedTargetRunId);
      if (!wokenReview) {
        throw new ProxyHttpError(403, 'SUPERVISOR_SCOPE_MISMATCH', 'The target does not belong to this managed SuperAgent');
      }
    }
  }
  return { scope, fence };
}

async function admitManagedTaskMutation(
  input: ManagedMutation & { action: 'review' | 'cancel'; rawBody: string; targetResource: string },
): Promise<AdmittedManagedAction | undefined> {
  const authority = await authorizeManagedMutation(input);
  if (!authority) return undefined;
  const { scope, fence } = authority;
  const { options, action, targetResource, rawBody, context, actor } = input;
  const digest = digestString(rawBody);
  const actionId = digestString(JSON.stringify([actor.runId, action, targetResource, digest]));
  const result = await options.superAgentHost.applyControllerOperation({
    ...scope,
    operation: { type: 'admit', from: fence, action, digest, actionId },
  }, context);
  if (result.status !== 'admitted') {
    throw new ProxyHttpError(409, result.status === 'duplicate' ? 'ACTION_ALREADY_ADMITTED' : 'STALE_SUPERVISOR',
      result.status === 'duplicate' ? 'The action has already been admitted' : 'The SuperAgent ownership generation has changed');
  }
  return { scope, fence, actionId, action, digest };
}

async function completeManagedTaskMutation(
  options: PodInvocationProxyHandlerOptions,
  admitted: AdmittedManagedAction | undefined,
  context: StoreContext,
): Promise<void> {
  if (!admitted) return;
  try {
    await options.superAgentHost.applyControllerOperation({
      ...admitted.scope,
      operation: {
        type: 'complete-action',
        actionId: admitted.actionId,
        action: admitted.action,
        digest: admitted.digest,
      },
    }, context);
  } catch (error) {
    logger.debug(`[PodInvocationProxy] Best-effort completion prune skipped for ${admitted.action}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function handleScopedTaskMutation(input: {
  request: AuthenticatedRequest;
  response: ServerResponse;
  auth: SolidAuthContext;
  podBaseUrl: string;
  options: PodInvocationProxyHandlerOptions;
}): Promise<void> {
  const { request, response, auth, podBaseUrl, options } = input;
  const actor = requireSuperAgentOrchestrationActor(auth);
  const taskDocUrl = new URL(TASK_INDEX_RELATIVE_PATH, podBaseUrl).toString();
  const rawBody = await readBodyText(request);
  const mutation = parseScopedRdfMutation({
    rawBody,
    contentType: request.headers['content-type'],
    documentUrl: taskDocUrl,
    allowDelete: true,
    allowedDeletePredicates: new Set<string>([PRED.status, PRED.metadata]),
  });

  const storeContext = buildStoreContext(auth);
  const authoritative = await loadAuthoritativeActorState(
    options.store,
    actor,
    storeContext,
    { requireAuthoritativeRun: true, requireActiveRun: true },
  );

  const subjects = groupTriplesBySubject(mutation.inserts);
  const taskSubjects = Array.from(subjects.entries()).filter(([subject, triples]) => {
    if (!subject.startsWith(`${taskDocUrl}#`)) {
      return false;
    }
    return triples.some((t) =>
      (t.predicate === RDF_TYPE && t.object === UDFS_TASK_CLASS)
      || t.predicate === PRED.instruction
      || t.predicate === PRED.prompt
      || t.predicate === PRED.status,
    );
  });

  if (taskSubjects.length !== 1) {
    throw new ProxyHttpError(
      400,
      'INVALID_ARGUMENT',
      'Task RDF mutation must target exactly one Task subject under .data/task/index.ttl#<id>',
    );
  }

  const [subjectIri, subjectTriples] = taskSubjects[0];
  const metaFields = extractMetadataFields(subjectTriples, subjects);
  const statusValues = getLiteralOrIriValues(subjectTriples, PRED.status).map((v) => v.toLowerCase());
  const instruction = firstValue(subjectTriples, PRED.instruction) ?? firstValue(subjectTriples, PRED.prompt);
  const isCancelMutation = statusValues.includes('cancelled') && !instruction;

  if (isCancelMutation) {
    const reason = nonEmptyString(metaFields.reason)
      ?? nonEmptyString(metaFields.cancelledReason)
      ?? firstValue(subjectTriples, PRED.description);
    if (!reason) {
      throw new ProxyHttpError(
        400,
        'INVALID_ARGUMENT',
        'Task cancellation RDF must include a non-empty reason (udfs:reason / udfs:cancelledReason / dcterms:description)',
      );
    }
    const supersededByTaskId = nonEmptyString(metaFields.supersededByTaskId);
    const managedCancel = await admitManagedTaskMutation({ options, actor, context: storeContext, podBaseUrl, run: authoritative.run,
      rawBody, action: 'cancel', targetTaskId: subjectIri, targetResource: taskDocUrl });
    const result = await options.superAgentHost.cancelTaskRun({
      taskId: subjectIri,
      reason,
      ...(supersededByTaskId ? { supersededByTaskId } : {}),
      callerTaskId: authoritative.taskId,
      callerRunId: actor.runId,
      storeContext,
    }, managedCancel);
    await completeManagedTaskMutation(options, managedCancel, storeContext);
    const location = resolveTaskResourceIri(result.taskId, taskDocUrl);

    logger.info(`[PodInvocationProxy] ${JSON.stringify({
      operation: 'task_cancel',
      actorRole: actor.agentRole,
      actorId: actor.agentId,
      taskId: result.taskId,
      cancelledRunIds: result.cancelledRunIds,
    })}`);

    response.setHeader('Location', location);
    response.setHeader('X-Xpod-Task-Id', result.taskId);
    sendJson(response, 200, {
      ok: true,
      ...result,
      location,
    });
    return;
  }

  // Task Dispatch mutation (must not contain DELETEs).
  if (mutation.deletes.length > 0 || mutation.isDeleteWhere) {
    throw new ProxyHttpError(
      400,
      'INVALID_ARGUMENT',
      'Task dispatch RDF mutation must only INSERT task triples (no DELETE allowed)',
    );
  }

  if (!instruction) {
    throw new ProxyHttpError(
      400,
      'INVALID_ARGUMENT',
      'Task dispatch RDF must include udfs:instruction or udfs:prompt',
    );
  }

  const rawTargetAgent = nonEmptyString(metaFields.targetAgentId)
    ?? nonEmptyString(metaFields.agentId)
    ?? stripAgentUriPrefix(firstValue(subjectTriples, PRED.assignedTo))
    ?? 'worker';
  const requestedAgentRole = nonEmptyString(metaFields.agentRole);

  // Anti-escalation: SuperAgent can ONLY dispatch workers, never another SuperAgent.
  if (
    requestedAgentRole?.toLowerCase() === 'superagent'
    || rawTargetAgent.toLowerCase() === 'superagent'
  ) {
    throw new ProxyHttpError(
      403,
      'PRIVILEGE_ESCALATION_FORBIDDEN',
      'Dispatching a task with agentRole="superagent" or agentId="superagent" is forbidden',
    );
  }

  if (!authoritative.workspace || !isWorkspaceRef(authoritative.workspace)) {
    throw new SuperAgentOrchestrationError(
      'INVALID_ARGUMENT',
      'Authoritative parent workspace is unavailable; refusing to dispatch worker task',
    );
  }

  const requestedWorkspace = firstValue(subjectTriples, PRED.workspace);
  const workspace: WorkspaceRef = requestedWorkspace
    ? assertWorkspaceWithinParent(requestedWorkspace, authoritative.workspace)
    : authoritative.workspace;

  const ownedPaths = normalizeOwnedPaths(metaFields.ownedPaths);
  const dependsOnTaskIds = normalizeStringList(metaFields.dependsOnTaskIds);
  const supersedesTaskId = nonEmptyString(metaFields.supersedesTaskId);
  const contextRefs = normalizeStringList(metaFields.contextRefs);

  if (supersedesTaskId && authoritative.taskId && sameTaskRefId(supersedesTaskId, authoritative.taskId)) {
    throw new SuperAgentOrchestrationError(
      'SELF_CANCELLATION_FORBIDDEN',
      'Cannot supersede or cancel the currently executing SuperAgent task',
    );
  }

  // Server-stamped causalChain: ALWAYS derived from authoritative state, NEVER trusted from client RDF!
  const nextCausalChain = advanceCausalChain(authoritative.causalChain, rawTargetAgent, {
    parentRunId: actor.runId,
    parentTaskId: authoritative.taskId,
    maxVisitsPerAgent: DEFAULT_CAUSAL_CHAIN_MAX_VISITS_PER_AGENT,
  });

  const requestedBudget = readBudgetLimits(metaFields.budget);
  const inheritedBudget = clampInheritedBudget(authoritative.budget, requestedBudget);

  const sanitizedAllowed = normalizeStringList(metaFields.allowedTools)?.filter(
    (tool) => !SUPERAGENT_ORCHESTRATION_TOOL_NAMES.has(tool.toLowerCase()),
  );
  const sanitizedDisallowed = Array.from(new Set([
    ...(normalizeStringList(metaFields.disallowedTools) ?? []),
    ...SUPERAGENT_ORCHESTRATION_TOOL_NAMES,
  ]));

  const notifyOnFinish = readOptionalBoolean(metaFields.notifyOnFinish);
  const waitForCompletion = readOptionalBoolean(metaFields.waitForCompletion);

  const executionDeviceId = nonEmptyString(metaFields.executionDeviceId);
  if (executionDeviceId && (executionDeviceId.length > 256 || waitForCompletion === true)) {
    throw new ProxyHttpError(400, 'INVALID_ARGUMENT', 'A placed Worker requires a device and background dispatch');
  }
  const rawSwarmRole = nonEmptyString(metaFields.swarmRole);
  const modelTier = nonEmptyString(metaFields.modelTier);
  if (rawSwarmRole !== undefined && !isSwarmWorkerRole(rawSwarmRole)) {
    throw new ProxyHttpError(
      400,
      'INVALID_ARGUMENT',
      `Invalid swarmRole "${rawSwarmRole}"; expected builder, verifier, or scout`,
    );
  }
  const managed = await authorizeManagedMutation({
    options, actor, context: storeContext, podBaseUrl, run: authoritative.run, action: 'dispatch',
  });
  const workKey = metaFields.workKey;
  if (workKey !== undefined && typeof workKey !== 'string') {
    throw new ProxyHttpError(400, 'INVALID_ARGUMENT', 'workKey must be a string');
  }
  if (executionDeviceId && !managed) {
    throw new ProxyHttpError(403, 'SUPERVISOR_SCOPE_MISMATCH', 'Device placement requires a managed SuperAgent');
  }
  const result = await options.superAgentHost.dispatchWorkerTask({
    ...(workKey !== undefined && { workKey }),
    title: firstValue(subjectTriples, PRED.title),
    instruction,
    targetAgentId: rawTargetAgent,
    workspace,
    ...(contextRefs ? { contextRefs } : {}),
    ...(ownedPaths ? { ownedPaths } : {}),
    ...(dependsOnTaskIds ? { dependsOnTaskIds } : {}),
    ...(supersedesTaskId ? { supersedesTaskId } : {}),
    ...(sanitizedAllowed && sanitizedAllowed.length > 0 ? { allowedTools: sanitizedAllowed } : {}),
    disallowedTools: sanitizedDisallowed,
    model: nonEmptyString(metaFields.model),
    runner: nonEmptyString(metaFields.runner),
    ...(rawSwarmRole ? { swarmRole: rawSwarmRole } : {}),
    ...(modelTier ? { modelTier } : {}),
    ...(executionDeviceId && { executionDeviceId }),
    agentRole: 'worker',
    parentTaskId: authoritative.taskId,
    parentRunId: actor.runId,
    parentThreadId: actor.threadId,
    notifyAgentId: notifyOnFinish === false ? undefined : actor.agentId,
    causalChain: nextCausalChain,
    budget: inheritedBudget,
    ...(waitForCompletion !== undefined ? { waitForCompletion } : {}),
    storeContext,
  }, managed);

  const location = resolveTaskResourceIri(result.taskId, taskDocUrl);

  logger.info(`[PodInvocationProxy] ${JSON.stringify({
    operation: 'task_dispatch',
    actorRole: actor.agentRole,
    actorId: actor.agentId,
    targetAgentId: rawTargetAgent,
    taskId: result.taskId,
    runId: result.runId,
    ownedPaths: result.ownedPaths,
    supersedesTaskId: result.supersedesTaskId,
    ...(rawSwarmRole ? { swarmRole: rawSwarmRole } : {}),
    ...(modelTier ? { modelTier } : {}),
  })}`);

  response.setHeader('Location', location);
  response.setHeader('X-Xpod-Task-Id', result.taskId);
  if (result.runId) {
    response.setHeader('X-Xpod-Run-Id', result.runId);
  }
  sendJson(response, 201, {
    ok: true,
    ...result,
    agentId: result.targetAgentId,
    agentRole: 'worker',
    location,
  });
}

async function handleScopedReportWrite(input: {
  request: AuthenticatedRequest;
  response: ServerResponse;
  auth: SolidAuthContext;
  podBaseUrl: string;
  relativePath: string;
  options: PodInvocationProxyHandlerOptions;
}): Promise<void> {
  const { request, response, auth, podBaseUrl, relativePath, options } = input;
  const actor = requireSuperAgentOrchestrationActor(auth);
  const reportDocUrl = new URL(relativePath, podBaseUrl).toString();
  const rawBody = await readBodyText(request);
  const mutation = parseScopedRdfMutation({
    rawBody,
    contentType: request.headers['content-type'],
    documentUrl: reportDocUrl,
    allowDelete: false,
  });

  const subjects = groupTriplesBySubject(mutation.inserts);
  const reportSubjects = Array.from(subjects.entries()).filter(([subject, triples]) => {
    if (!subject.startsWith(`${reportDocUrl}#`)) {
      return false;
    }
    return triples.some((t) =>
      (t.predicate === RDF_TYPE && t.object === UDFS_REPORT_CLASS)
      || t.predicate === PRED.outcome
      || t.predicate === PRED.abstract
      || t.predicate === PRED.task,
    );
  });

  if (reportSubjects.length !== 1) {
    throw new ProxyHttpError(
      400,
      'INVALID_ARGUMENT',
      'Report RDF mutation must target exactly one Report subject under the target reports.ttl document',
    );
  }

  const [, subjectTriples] = reportSubjects[0];
  const metaFields = extractMetadataFields(subjectTriples, subjects);

  // Anti-spoofing: inspect ALL reviewer/actor/reviewerAgentId values in RDF; every supplied value MUST match signed auth.actor.agentId!
  const suppliedReviewers = getLiteralOrIriValues(subjectTriples, PRED.reviewedBy);
  const suppliedActors = getLiteralOrIriValues(subjectTriples, PRED.creator);
  const suppliedMetaReviewers = normalizeStringList(metaFields.reviewerAgentId) ?? [];
  for (const supplied of [...suppliedReviewers, ...suppliedActors, ...suppliedMetaReviewers]) {
    if (!matchesSignedAgentIdentity(supplied, actor.agentId)) {
      throw new ProxyHttpError(
        403,
        'ACTOR_SPOOFING_FORBIDDEN',
        `Supplied reviewer/actor "${supplied}" does not match signed agent identity "${actor.agentId}"`,
      );
    }
  }

  const taskId = firstValue(subjectTriples, PRED.task) ?? firstValue(subjectTriples, PRED.about);
  if (!taskId) {
    throw new ProxyHttpError(400, 'INVALID_ARGUMENT', 'Report RDF must specify udfs:task or schema:about');
  }
  const summary = firstValue(subjectTriples, PRED.abstract);
  if (!summary) {
    throw new ProxyHttpError(400, 'INVALID_ARGUMENT', 'Report RDF must specify dcterms:abstract (summary)');
  }

  const rawOutcomeOrVerdict = nonEmptyString(metaFields.verdict) ?? firstValue(subjectTriples, PRED.outcome);
  const verdict = parseReviewVerdict(rawOutcomeOrVerdict);
  if (!verdict) {
    throw new ProxyHttpError(
      400,
      'INVALID_ARGUMENT',
      'Report RDF must specify udfs:outcome (accepted/rejected/change_requested) or verdict (approved/rejected/change_requested)',
    );
  }

  const runId = firstValue(subjectTriples, PRED.run);
  if (runId) {
    validateScopedPodResourceRef(runId, podBaseUrl, 'udfs:run');
  }
  const evidenceIds = normalizeStringList(getLiteralOrIriValues(subjectTriples, PRED.evidence)) ?? [];
  for (const evidenceId of evidenceIds) {
    validateScopedPodResourceRef(evidenceId, podBaseUrl, 'udfs:evidence');
  }
  const findings = normalizeStringList(metaFields.findings) ?? [];
  const nextAction = nonEmptyString(metaFields.nextAction);

  const storeContext = buildStoreContext(auth);
  const authoritative = await loadAuthoritativeActorState(
    options.store,
    actor,
    storeContext,
    { requireAuthoritativeRun: true, requireActiveRun: true },
  );

  const causalChain = authoritative.causalChain ?? createRootCausalChain({
    rootTriggerId: taskId,
    agentId: actor.agentId,
  });

  const caller = await loadCommittedControlRun(options, actor.runId, storeContext);
  const parentScope = supervisorRunScope(caller, podBaseUrl);
  if (!parentScope || !await isCommittedSuperAgentRun(options, caller, actor.agentId, podBaseUrl, storeContext)) {
    throw new ProxyHttpError(403, 'SUPERVISOR_SCOPE_MISMATCH', 'A signed controller Run is required');
  }
  assertSignedControlScope(actor, parentScope, podBaseUrl);
  const reviewerRunId = nonEmptyString(metaFields.reviewerRunId);
  if (reviewerRunId) validateScopedPodResourceRef(reviewerRunId, podBaseUrl, 'udfs:reviewerRunId');
  // The independent review CAS is the admission and the durable receipt.
  // Hashing the CLI envelope here would give retries a different identity.
  const result = await options.superAgentHost.submitReviewReport({
    taskId, reviewerRunId,
    ...(runId ? { runId } : {}),
    callerRunId: actor.runId,
    reviewerAgentId: actor.agentId,
    verdict,
    reportOutcome: mapReviewVerdictToReportOutcome(verdict),
    summary,
    evidenceIds,
    findings,
    ...(nextAction ? { nextAction } : {}),
    causalChain,
    storeContext,
  });

  const location = resolveReportResourceIri(result.reportId, podBaseUrl);

  logger.info(`[PodInvocationProxy] ${JSON.stringify({
    operation: 'report_write',
    actorRole: actor.agentRole,
    actorId: actor.agentId,
    taskId: result.taskId,
    reportId: result.reportId,
    verdict: result.verdict,
    evidenceCount: result.evidenceIds.length,
  })}`);

  response.setHeader('Location', location);
  response.setHeader('X-Xpod-Report-Id', result.reportId);
  sendJson(response, 201, {
    ok: true,
    ...result,
    outcome: result.reportOutcome,
    evidenceCount: result.evidenceIds.length,
    location,
  });
}

function requireSuperAgentOrchestrationActor(auth: SolidAuthContext): AgentActorTokenContext {
  if (auth.actor?.agentRole !== 'superagent' || !auth.scopes?.includes('orchestrate:tasks')) {
    throw new ProxyHttpError(
      403,
      'FORBIDDEN',
      'SuperAgent orchestrate:tasks scope and signed actor identity are required',
    );
  }
  return auth.actor;
}

function parseScopedRdfMutation(input: {
  rawBody: string;
  contentType: string | undefined;
  documentUrl: string;
  allowDelete: boolean;
  allowedDeletePredicates?: Set<string>;
}): ParsedRdfMutation {
  const mime = (input.contentType ?? '').split(';', 1)[0].trim().toLowerCase();
  if (!input.rawBody.trim()) {
    throw new ProxyHttpError(400, 'INVALID_ARGUMENT', 'RDF mutation body must not be empty');
  }

  if (mime === 'application/sparql-update') {
    return parseSparqlUpdateMutation(input.rawBody, input.documentUrl, input.allowDelete, input.allowedDeletePredicates);
  }
  if (mime === 'text/turtle') {
    return parseTurtleMutation(input.rawBody, input.documentUrl);
  }

  throw new ProxyHttpError(
    415,
    'UNSUPPORTED_MEDIA_TYPE',
    'Expected Content-Type: application/sparql-update or text/turtle',
  );
}

function parseTurtleMutation(rawBody: string, documentUrl: string): ParsedRdfMutation {
  let quads;
  try {
    const parser = new TurtleParser({ baseIRI: documentUrl });
    quads = parser.parse(rawBody);
  } catch (error) {
    throw new ProxyHttpError(
      400,
      'INVALID_RDF',
      `Invalid Turtle payload: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const inserts: ParsedRdfTriple[] = [];
  for (const quad of quads) {
    if (quad.graph && quad.graph.termType !== 'DefaultGraph') {
      throw new ProxyHttpError(400, 'FORBIDDEN_OPERATION', 'Named graphs are not allowed in scoped Pod mutations');
    }
    const triple = toParsedTriple(quad.subject, quad.predicate, quad.object);
    assertSubjectInDocumentScope(triple, documentUrl);
    inserts.push(triple);
  }

  if (inserts.length === 0) {
    throw new ProxyHttpError(400, 'INVALID_ARGUMENT', 'Turtle payload contains no triples');
  }

  return { inserts, deletes: [], isDeleteWhere: false };
}

function parseSparqlUpdateMutation(
  rawBody: string,
  documentUrl: string,
  allowDelete: boolean,
  allowedDeletePredicates?: Set<string>,
): ParsedRdfMutation {
  let parsed: ReturnType<InstanceType<typeof SparqlParser>['parse']>;
  try {
    const parser = new SparqlParser({ baseIRI: documentUrl });
    parsed = parser.parse(rawBody);
  } catch (error) {
    throw new ProxyHttpError(
      400,
      'INVALID_RDF',
      `Invalid SPARQL Update payload: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (parsed.type !== 'update') {
    throw new ProxyHttpError(400, 'FORBIDDEN_OPERATION', 'Expected a SPARQL Update operation');
  }

  const update = parsed as SparqlUpdate;
  const inserts: ParsedRdfTriple[] = [];
  const deletes: ParsedRdfTriple[] = [];
  let isDeleteWhere = false;

  for (const op of update.updates as Array<Record<string, unknown>>) {
    const updateType = typeof op.updateType === 'string' ? op.updateType : '';
    const opType = typeof op.type === 'string' ? op.type : '';

    // Strictly reject destructive graph management operations.
    if (
      opType === 'clear'
      || opType === 'drop'
      || opType === 'load'
      || opType === 'copy'
      || opType === 'move'
      || opType === 'add'
      || opType === 'create'
    ) {
      throw new ProxyHttpError(
        403,
        'FORBIDDEN_OPERATION',
        `Destructive SPARQL operation "${opType.toUpperCase()}" is forbidden`,
      );
    }

    if (op.graph !== undefined || op.using !== undefined) {
      throw new ProxyHttpError(403, 'FORBIDDEN_OPERATION', 'SPARQL WITH/USING/GRAPH targeting is forbidden');
    }

    if (updateType === 'insert') {
      extractQuadsFromUpdateBlocks(op.insert, documentUrl, inserts, false);
      continue;
    }

    if (updateType === 'delete' || updateType === 'deletewhere' || updateType === 'insertdelete') {
      if (!allowDelete) {
        throw new ProxyHttpError(403, 'FORBIDDEN_OPERATION', 'DELETE operations are forbidden on this resource');
      }
      if (updateType === 'deletewhere') {
        isDeleteWhere = true;
      }
      if (op.delete !== undefined) {
        const extractedDeletes: ParsedRdfTriple[] = [];
        extractQuadsFromUpdateBlocks(op.delete, documentUrl, extractedDeletes, true);
        for (const triple of extractedDeletes) {
          if (triple.subjectType !== 'NamedNode' || !triple.subject.startsWith(`${documentUrl}#`)) {
            throw new ProxyHttpError(
              403,
              'FORBIDDEN_OPERATION',
              'DELETE must target an exact concrete subject within the target document',
            );
          }
          if (
            triple.predicateType !== 'NamedNode'
            || (allowedDeletePredicates && !allowedDeletePredicates.has(triple.predicate))
          ) {
            throw new ProxyHttpError(
              403,
              'FORBIDDEN_OPERATION',
              `DELETE predicate "${triple.predicate}" is forbidden`,
            );
          }
          deletes.push(triple);
        }
      }
      if (op.insert !== undefined) {
        extractQuadsFromUpdateBlocks(op.insert, documentUrl, inserts, false);
      }
      if (op.where !== undefined) {
        assertSafeUpdateWhereClause(op.where, documentUrl);
      }
      continue;
    }

    throw new ProxyHttpError(
      403,
      'FORBIDDEN_OPERATION',
      `Unsupported or forbidden SPARQL Update operation: ${updateType || opType || 'unknown'}`,
    );
  }

  if (inserts.length === 0) {
    throw new ProxyHttpError(400, 'INVALID_ARGUMENT', 'SPARQL Update must insert at least one triple');
  }

  return { inserts, deletes, isDeleteWhere };
}

function extractQuadsFromUpdateBlocks(
  blocks: unknown,
  documentUrl: string,
  target: ParsedRdfTriple[],
  allowVariablesInObject: boolean,
): void {
  if (!Array.isArray(blocks)) {
    return;
  }
  for (const block of blocks as Array<Record<string, unknown>>) {
    if (!block || typeof block !== 'object') {
      continue;
    }
    if (block.type === 'graph') {
      throw new ProxyHttpError(403, 'FORBIDDEN_OPERATION', 'Named GRAPH blocks are forbidden');
    }
    if (block.type !== 'bgp' || !Array.isArray(block.triples)) {
      throw new ProxyHttpError(403, 'FORBIDDEN_OPERATION', `Unsupported SPARQL Update block type: ${String(block.type)}`);
    }
    for (const rawTriple of block.triples as Array<{ subject: any; predicate: any; object: any }>) {
      const triple = toParsedTriple(rawTriple.subject, rawTriple.predicate, rawTriple.object);
      if (!allowVariablesInObject && (triple.subjectType === 'Variable' || triple.predicateType === 'Variable' || triple.objectType === 'Variable')) {
        throw new ProxyHttpError(400, 'FORBIDDEN_OPERATION', 'Variables are not allowed in INSERT triples');
      }
      assertSubjectInDocumentScope(triple, documentUrl);
      target.push(triple);
    }
  }
}

function assertSafeUpdateWhereClause(whereBlocks: unknown, documentUrl: string): void {
  if (!Array.isArray(whereBlocks)) {
    return;
  }
  for (const block of whereBlocks as Array<Record<string, unknown>>) {
    if (!block || typeof block !== 'object') {
      continue;
    }
    if (block.type === 'graph' || block.type === 'service') {
      throw new ProxyHttpError(403, 'FORBIDDEN_OPERATION', `SPARQL ${String(block.type).toUpperCase()} clause is forbidden`);
    }
    if (block.type === 'optional' && Array.isArray(block.patterns)) {
      assertSafeUpdateWhereClause(block.patterns, documentUrl);
      continue;
    }
    if (block.type === 'bgp' && Array.isArray(block.triples)) {
      for (const rawTriple of block.triples as Array<{ subject: any; predicate: any; object: any }>) {
        const triple = toParsedTriple(rawTriple.subject, rawTriple.predicate, rawTriple.object);
        if (triple.subjectType !== 'NamedNode' || !triple.subject.startsWith(`${documentUrl}#`)) {
          throw new ProxyHttpError(
            403,
            'FORBIDDEN_OPERATION',
            'SPARQL Update WHERE patterns must bind an exact subject inside the target document',
          );
        }
      }
      continue;
    }
    throw new ProxyHttpError(
      403,
      'FORBIDDEN_OPERATION',
      `Unsupported SPARQL Update WHERE pattern type: ${String(block.type)}`,
    );
  }
}

function toParsedTriple(subject: any, predicate: any, object: any): ParsedRdfTriple {
  const subjectType = subject?.termType === 'NamedNode'
    ? 'NamedNode'
    : subject?.termType === 'BlankNode'
      ? 'BlankNode'
      : 'Variable';
  const predicateType = predicate?.termType === 'NamedNode' ? 'NamedNode' : 'Variable';
  const objectType = object?.termType === 'NamedNode'
    ? 'NamedNode'
    : object?.termType === 'BlankNode'
      ? 'BlankNode'
      : object?.termType === 'Literal'
        ? 'Literal'
        : 'Variable';
  return {
    subjectType,
    subject: typeof subject?.value === 'string' ? subject.value : '',
    predicateType,
    predicate: typeof predicate?.value === 'string' ? predicate.value : '',
    objectType,
    object: typeof object?.value === 'string' ? object.value : '',
    ...(object?.datatype?.value ? { datatype: String(object.datatype.value) } : {}),
  };
}

function assertSubjectInDocumentScope(triple: ParsedRdfTriple, documentUrl: string): void {
  if (triple.subjectType === 'BlankNode') {
    return;
  }
  if (triple.subjectType !== 'NamedNode' || !triple.subject.startsWith(`${documentUrl}#`)) {
    throw new ProxyHttpError(
      403,
      'FORBIDDEN_OPERATION',
      `RDF subject "${triple.subject}" is outside the target document scope "${documentUrl}#..."`,
    );
  }
}

function groupTriplesBySubject(triples: ParsedRdfTriple[]): Map<string, ParsedRdfTriple[]> {
  const grouped = new Map<string, ParsedRdfTriple[]>();
  for (const triple of triples) {
    const key = triple.subjectType === 'BlankNode' ? `_:${triple.subject}` : triple.subject;
    let list = grouped.get(key);
    if (!list) {
      list = [];
      grouped.set(key, list);
    }
    list.push(triple);
  }
  return grouped;
}

function getLiteralOrIriValues(triples: ParsedRdfTriple[], predicate: string): string[] {
  return triples
    .filter((t) => t.predicate === predicate && (t.objectType === 'Literal' || t.objectType === 'NamedNode'))
    .map((t) => t.object.trim())
    .filter((v) => v.length > 0);
}

function firstValue(triples: ParsedRdfTriple[], predicate: string): string | undefined {
  return getLiteralOrIriValues(triples, predicate)[0];
}

function extractMetadataFields(
  subjectTriples: ParsedRdfTriple[],
  allSubjects: Map<string, ParsedRdfTriple[]>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const metaTriples = subjectTriples.filter((t) => t.predicate === PRED.metadata);

  for (const metaRef of metaTriples) {
    if (metaRef.objectType === 'Literal') {
      try {
        const parsed = JSON.parse(metaRef.object);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          if ('workKey' in parsed && Object.hasOwn(result, 'workKey')) {
            throw new ProxyHttpError(400, 'INVALID_ARGUMENT', 'An action must have only one workKey');
          }
          Object.assign(result, parsed as Record<string, unknown>);
        }
      } catch (error) {
        if (error instanceof ProxyHttpError) throw error;
        // Ignore unparseable literal metadata.
      }
      continue;
    }

    const nodeKey = metaRef.objectType === 'BlankNode' ? `_:${metaRef.object}` : metaRef.object;
    const subTriples = allSubjects.get(nodeKey);
    if (!subTriples) {
      continue;
    }

    const multiFields = new Set([
      'ownedPaths',
      'dependsOnTaskIds',
      'contextRefs',
      'findings',
      'allowedTools',
      'disallowedTools',
      'reviewerAgentId',
    ]);

    for (const st of subTriples) {
      const key = st.predicate.startsWith(UDFS_NS)
        ? st.predicate.slice(UDFS_NS.length)
        : st.predicate.startsWith(DCTERMS_NS)
          ? st.predicate.slice(DCTERMS_NS.length)
          : undefined;
      if (!key) {
        continue;
      }
      if (key === 'budget') {
        if (st.objectType === 'Literal') {
          try {
            result.budget = JSON.parse(st.object);
          } catch {
            // ignore
          }
        } else {
          const budgetKey = st.objectType === 'BlankNode' ? `_:${st.object}` : st.object;
          const budgetTriples = allSubjects.get(budgetKey) ?? [];
          const budgetObj: Record<string, number> = {};
          for (const bt of budgetTriples) {
            if (!bt.predicate.startsWith(UDFS_NS)) continue;
            const bField = bt.predicate.slice(UDFS_NS.length);
            const num = Number(bt.object);
            if (Number.isFinite(num)) {
              budgetObj[bField] = num;
            }
          }
          if (Object.keys(budgetObj).length > 0) {
            result.budget = budgetObj;
          }
        }
        continue;
      }

      if (key === 'workKey' && (Object.hasOwn(result, key) || st.objectType !== 'Literal')) {
        throw new ProxyHttpError(400, 'INVALID_ARGUMENT', 'An action must have a single literal workKey');
      }
      const rawVal = decodeRdfValue(st);
      if (multiFields.has(key)) {
        const existing = Array.isArray(result[key]) ? (result[key] as unknown[]) : [];
        if (Array.isArray(rawVal)) {
          existing.push(...rawVal);
        } else if (rawVal !== undefined) {
          existing.push(rawVal);
        }
        result[key] = existing;
      } else {
        result[key] = rawVal;
      }
    }
  }

  return result;
}

function decodeRdfValue(triple: ParsedRdfTriple): unknown {
  if (triple.objectType === 'NamedNode') {
    return triple.object;
  }
  if (triple.objectType !== 'Literal') {
    return undefined;
  }
  const dt = triple.datatype ?? '';
  if (dt.endsWith('#boolean')) {
    return triple.object === 'true' || triple.object === '1';
  }
  if (dt.endsWith('#integer') || dt.endsWith('#decimal') || dt.endsWith('#double') || dt.endsWith('#float')) {
    const n = Number(triple.object);
    return Number.isFinite(n) ? n : triple.object;
  }
  return triple.object;
}

function stripAgentUriPrefix(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.startsWith('urn:xpod:agent:')) {
    return trimmed.slice('urn:xpod:agent:'.length).trim() || undefined;
  }
  return trimmed || undefined;
}

function matchesSignedAgentIdentity(supplied: string, signedAgentId: string): boolean {
  const normalizedSupplied = supplied.trim();
  const normalizedSigned = signedAgentId.trim();
  return normalizedSupplied === normalizedSigned
    || normalizedSupplied === `urn:xpod:agent:${normalizedSigned}`;
}

function parseReviewVerdict(raw: string | undefined): ReviewReportVerdict | undefined {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === 'approved' || normalized === 'accepted') {
    return 'approved';
  }
  if (normalized === 'rejected') {
    return 'rejected';
  }
  if (normalized === 'change_requested' || normalized === 'needs_changes') {
    return 'change_requested';
  }
  return undefined;
}

function resolveTaskResourceIri(taskId: string, taskDocUrl: string): string {
  if (/^https?:\/\//iu.test(taskId)) {
    return taskId;
  }
  if (taskId.startsWith('#')) {
    return `${taskDocUrl}${taskId}`;
  }
  return new URL(taskId, taskDocUrl).toString();
}

function resolveReportResourceIri(reportId: string, podBaseUrl: string): string {
  if (/^https?:\/\//iu.test(reportId)) {
    return reportId;
  }
  const dataRoot = new URL('.data/', podBaseUrl).toString();
  return new URL(reportId.replace(/^\/+/u, ''), dataRoot).toString();
}

function resolveSafeSparqlAccept(rawAccept: string | undefined): string {
  if (rawAccept && rawAccept.toLowerCase().includes('application/sparql-results+json')) {
    return 'application/sparql-results+json, application/json';
  }
  return 'application/sparql-results+json, application/json';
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
  options: { requireAuthoritativeRun?: boolean; requireActiveRun?: boolean } = {},
): Promise<{
  taskId?: string;
  workspace?: string;
  causalChain: CausalChain;
  budget?: SuperAgentBudgetLimits;
  run?: RunRecordData;
}> {
  let run: RunRecordData | undefined;
  try {
    run = await (store.loadCommittedRun ?? store.loadRun).call(store, actor.runId, context);
  } catch (error) {
    rethrowIfPodAuthError(error);
    if (options.requireAuthoritativeRun) {
      throw new ProxyHttpError(
        403,
        'INACTIVE_ACTOR_RUN',
        `Unable to load authoritative SuperAgent run: ${actor.runId}`,
      );
    }
    run = undefined;
  }

  if (options.requireAuthoritativeRun && !run) {
    throw new ProxyHttpError(
      403,
      'INACTIVE_ACTOR_RUN',
      `Authoritative SuperAgent run is missing: ${actor.runId}`,
    );
  }

  if (options.requireActiveRun && run) {
    if (isTerminalRunStatus(run.status) || Boolean(run.cancelRequestedAt)) {
      throw new ProxyHttpError(
        403,
        'INACTIVE_ACTOR_RUN',
        `SuperAgent run "${actor.runId}" is no longer active (status=${run.status})`,
      );
    }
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
    ...(run ? { run } : {}),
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

function handleProxyError(response: ServerResponse, error: unknown): void {
  if (error instanceof ProxyHttpError) {
    sendJson(response, error.statusCode, {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        ...(error.details ?? {}),
      },
    });
    return;
  }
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
      throw new ProxyHttpError(413, 'PAYLOAD_TOO_LARGE', `Request body exceeds ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readOptionalBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
  }
  return undefined;
}

function normalizeStringList(values: unknown): string[] | undefined {
  if (!Array.isArray(values)) {
    if (typeof values === 'string' && values.trim().length > 0) {
      return [values.trim()];
    }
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

function assertNoUpstreamRedirect(upstream: Response, controller: AbortController): void {
  if (upstream.status >= 300 && upstream.status < 400 && upstream.status !== 304) {
    controller.abort();
    void upstream.body?.cancel().catch(() => undefined);
    throw new ProxyHttpError(
      502,
      'UPSTREAM_REDIRECT_BLOCKED',
      `Upstream Pod redirect (HTTP ${upstream.status}) is blocked for agent invocation requests`,
    );
  }
}

async function readBoundedErrorDetail(upstream: Response, controller: AbortController): Promise<string> {
  try {
    const buf = await readBoundedResponseBuffer(
      upstream,
      4096,
      controller,
      () => new ProxyHttpError(502, 'UPSTREAM_ERROR', 'Upstream error response truncated'),
    );
    return buf.toString('utf8');
  } catch {
    return '';
  }
}

async function readBoundedResponseBuffer(
  upstream: Response,
  maxBytes: number,
  controller: AbortController,
  onOverflow: () => ProxyHttpError,
): Promise<Buffer> {
  const contentLengthHeader = upstream.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const declared = Number.parseInt(contentLengthHeader.trim(), 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      controller.abort();
      void upstream.body?.cancel().catch(() => undefined);
      throw onOverflow();
    }
  }

  if (upstream.body && typeof upstream.body.getReader === 'function') {
    const reader = upstream.body.getReader();
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (!value || value.byteLength === 0) {
          continue;
        }
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          controller.abort();
          await reader.cancel().catch(() => undefined);
          throw onOverflow();
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, totalBytes);
  }

  const buffer = Buffer.from(await upstream.arrayBuffer());
  if (buffer.byteLength > maxBytes) {
    throw onOverflow();
  }
  return buffer;
}

function validateScopedPodResourceRef(rawRef: string, podBaseUrl: string, label: string): void {
  const trimmed = rawRef.trim();
  if (!trimmed || DISALLOWED_IRI_CHARS_PATTERN.test(trimmed)) {
    throw new ProxyHttpError(
      400,
      'INVALID_ARGUMENT',
      `${label} contains illegal characters or whitespace`,
    );
  }

  const podUrl = new URL(podBaseUrl);
  const podBasePath = podUrl.pathname;

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(trimmed) || trimmed.includes(':')) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new ProxyHttpError(400, 'INVALID_ARGUMENT', `${label} is not a valid URI: ${rawRef}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new ProxyHttpError(
        400,
        'INVALID_ARGUMENT',
        `${label} must use http or https scheme (got ${parsed.protocol})`,
      );
    }
    if (parsed.username || parsed.password) {
      throw new ProxyHttpError(400, 'INVALID_ARGUMENT', `${label} must not embed credentials`);
    }
    if (parsed.origin !== podUrl.origin) {
      throw new ProxyHttpError(
        403,
        'FORBIDDEN',
        `${label} origin (${parsed.origin}) escapes authenticated Pod origin`,
      );
    }
    const rawPathPart = trimmed.slice(trimmed.indexOf('://') + 3);
    const slashIdx = rawPathPart.indexOf('/');
    const rawPathnameWithQuery = slashIdx >= 0 ? rawPathPart.slice(slashIdx) : '/';
    const rawPathname = rawPathnameWithQuery.split(/[?#]/u, 1)[0] || '/';
    const canonicalPathname = canonicalizePodRequestPathname(rawPathname);
    const relativePath = extractContainedRelativePath(canonicalPathname, podBasePath);
    assertNonSensitiveRelativePath(relativePath, 'GET');
    return;
  }

  // Relative Pod resource reference (e.g. "evidence/2026/12/03/evidence.ttl#ev_1" or "task/t1/.../runs.ttl#r1").
  if (
    trimmed.startsWith('/')
    || trimmed.startsWith('//')
    || trimmed.includes('\\')
    || trimmed.includes('?')
    || /%(?:2e|2f|5c|25|00|[01][0-9a-f]|7f)/iu.test(trimmed)
  ) {
    throw new ProxyHttpError(
      400,
      'INVALID_ARGUMENT',
      `${label} relative reference contains forbidden prefix, separator, or percent-encoding`,
    );
  }
  const [pathPart] = trimmed.split('#', 1);
  if (!pathPart) {
    throw new ProxyHttpError(400, 'INVALID_ARGUMENT', `${label} relative reference must include a resource path`);
  }
  if (pathPart.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new ProxyHttpError(400, 'INVALID_ARGUMENT', `${label} relative reference must not contain empty or dot segments`);
  }
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(pathPart);
  } catch {
    throw new ProxyHttpError(400, 'INVALID_ARGUMENT', `${label} contains malformed percent-encoding`);
  }
  if (
    decodedPath.startsWith('/')
    || decodedPath.includes('\\')
    || decodedPath.split('/').some((seg) => !seg || seg === '.' || seg === '..')
  ) {
    throw new ProxyHttpError(400, 'INVALID_ARGUMENT', `${label} decoded path is unsafe`);
  }
  const forbiddenReason = findForbiddenPodRelativePathReason(pathPart);
  if (forbiddenReason) {
    throw new ProxyHttpError(403, 'FORBIDDEN_PATH', `${label}: ${forbiddenReason}`);
  }
}

function sendJson(response: ServerResponse, statusCode: number, payload: unknown): void {
  response.statusCode = statusCode;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.end(JSON.stringify(payload));
}
