import type { StoreContext } from '../chatkit/store';
import { isWorkspaceRef, type WorkspaceRef } from '../workspace/types';
import type { AgentRole } from './AgentRuntimeTypes';
import type { SwarmWorkerRole } from './SwarmTierPolicy';
import {
  advanceCausalChain,
  CausalChainError,
  createRootCausalChain,
  DEFAULT_CAUSAL_CHAIN_MAX_VISITS_PER_AGENT,
  type CausalChain,
  type CausalChainErrorCode,
} from './CausalChain';
import type { CustomToolsResolver, PiCustomToolDefinition } from './RunExecutionBackend';

export type { AgentRole } from './AgentRuntimeTypes';

export const SUPERAGENT_DISPATCH_WORKER_TASK_TOOL = 'dispatch_worker_task';
export const SUPERAGENT_GET_TASK_RUN_RESULT_TOOL = 'get_task_run_result';
export const SUPERAGENT_SUBMIT_REVIEW_REPORT_TOOL = 'submit_review_report';
export const SUPERAGENT_LIST_TASKS_TOOL = 'list_tasks';
export const SUPERAGENT_CANCEL_TASK_RUN_TOOL = 'cancel_task_run';

export const SUPERAGENT_ORCHESTRATION_TOOL_NAMES = new Set<string>([
  SUPERAGENT_DISPATCH_WORKER_TASK_TOOL,
  SUPERAGENT_GET_TASK_RUN_RESULT_TOOL,
  SUPERAGENT_SUBMIT_REVIEW_REPORT_TOOL,
  SUPERAGENT_LIST_TASKS_TOOL,
  SUPERAGENT_CANCEL_TASK_RUN_TOOL,
]);

export type SuperAgentOrchestrationErrorCode =
  | 'DISPATCH_CONFLICT'
  | 'WORKSPACE_PATH_CONFLICT'
  | 'TASK_DEPENDENCIES_NOT_READY'
  | 'REVIEW_CONFLICT'
  | 'STALE_SUPERVISOR'
  | 'SELF_CANCELLATION_FORBIDDEN'
  | 'TASK_NOT_FOUND'
  | 'INVALID_ARGUMENT';

export interface SuperAgentOrchestrationErrorDetails {
  conflictingTaskId?: string;
  overlappingPaths?: string[];
  hint?: string;
  pendingDependencies?: string[];
  failedDependencies?: string[];
}

export class SuperAgentOrchestrationError extends Error {
  public readonly code: SuperAgentOrchestrationErrorCode;
  public readonly details: SuperAgentOrchestrationErrorDetails;

  public constructor(
    code: SuperAgentOrchestrationErrorCode,
    message: string,
    details: SuperAgentOrchestrationErrorDetails = {},
  ) {
    super(message);
    this.name = 'SuperAgentOrchestrationError';
    this.code = code;
    this.details = details;
  }
}

export interface SuperAgentBudgetLimits {
  maxRuns?: number;
  maxTokens?: number;
  maxDurationMs?: number;
  maxCostUsd?: number;
}

export interface SuperAgentToolContext {
  role?: AgentRole;
  agentId: string;
  runId: string;
  threadId: string;
  taskId?: string;
  workspace: WorkspaceRef;
  causalChain: CausalChain;
  budget?: SuperAgentBudgetLimits;
  storeContext?: StoreContext;
}

export interface DispatchWorkerTaskHostInput {
  /** Stable caller-supplied key within the parent task; required for managed dispatch. */
  workKey?: string;
  title?: string;
  instruction: string;
  targetAgentId: string;
  workspace: WorkspaceRef;
  contextRefs?: string[];
  /** Relative workspace path boundaries owned by this worker (normalized, no traversal). */
  ownedPaths?: string[];
  /** Prerequisite task IDs that must already be completed before this worker can start. */
  dependsOnTaskIds?: string[];
  /** Existing task ID that this worker replaces; host cancels and marks it superseded first. */
  supersedesTaskId?: string;
  allowedTools?: string[];
  disallowedTools?: string[];
  model?: string;
  /** Optional declarative Swarm model tier (e.g. 'deepseek', 'hydrogen', 'fast', 'balanced', 'strong'). */
  modelTier?: string;
  /** Optional Swarm worker specialization (`builder`, `verifier`, `scout`). Read-only roles automatically block write tools. */
  swarmRole?: SwarmWorkerRole;
  runner?: string;
  /** A verified placement supplied by the controller, never by the model tool. */
  executionDeviceId?: string;
  /** Dispatched workers are always locked to the 'worker' role with no dispatch tools. */
  agentRole: 'worker';
  parentTaskId?: string;
  parentRunId: string;
  parentThreadId: string;
  notifyAgentId?: string;
  causalChain: CausalChain;
  budget?: SuperAgentBudgetLimits;
  /** When true, wait for the worker run to complete synchronously instead of running in background. */
  waitForCompletion?: boolean;
  storeContext?: StoreContext;
}

export interface DispatchWorkerTaskResult {
  taskId: string;
  dispatchPending?: true;
  replayed?: true;
  runId?: string;
  threadId?: string;
  status: string;
  targetAgentId: string;
  causalChain: CausalChain;
  ownedPaths?: string[];
  dependsOnTaskIds?: string[];
  supersedesTaskId?: string;
}

export type SuperAgentListTasksStatusFilter =
  | 'all'
  | 'active'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface ListTasksHostInput {
  parentTaskId?: string;
  status?: SuperAgentListTasksStatusFilter;
  limit?: number;
  storeContext?: StoreContext;
}

interface TaskAssignment {
  workKey?: string;
  /** Task routing intent. A device confirms execution separately on the Run. */
  assignedDeviceId?: string;
}

interface RunObservation {
  runId: string;
  status: string;
  deliveryState?: 'pending' | 'accepted';
  executionDeviceId?: string;
  /** Last recorded Run heartbeat and lease boundary in Unix seconds, when provided by the runner. */
  heartbeatAt?: number;
  leaseExpiresAt?: number;
  outputSummary?: string;
}

export interface SuperAgentTaskProgressItem extends TaskAssignment {
  taskId: string;
  title?: string;
  status: string;
  agentId?: string;
  agentRole?: AgentRole;
  parentTaskId?: string;
  ownedPaths?: string[];
  dependsOnTaskIds?: string[];
  supersededByTaskId?: string;
  supersedesTaskId?: string;
  latestRun?: RunObservation;
  evidenceCount: number;
  reportCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface ListTasksResult {
  tasks: SuperAgentTaskProgressItem[];
  total: number;
}

export interface CancelTaskRunHostInput {
  taskId: string;
  reason: string;
  supersededByTaskId?: string;
  /** Current caller identifiers used to forbid self-cancellation deadlock. */
  callerRunId?: string;
  callerTaskId?: string;
  callerThreadId?: string;
  storeContext?: StoreContext;
}

export interface CancelTaskRunResult {
  taskId: string;
  previousStatus: string;
  taskStatus: string;
  cancelledRunIds: string[];
  alreadyTerminal: boolean;
  reason: string;
  superseded: true;
  supersededByTaskId?: string;
}

export interface GetTaskRunResultHostInput {
  taskId: string;
  runId?: string;
  includeSteps?: boolean;
  storeContext?: StoreContext;
}

export interface TaskRunEvidenceSummary {
  id: string;
  evidenceKind: string;
  summary?: string;
  source?: string;
  outcome?: string;
  createdAt?: string | number;
}

export interface TaskRunApprovalSummary {
  id: string;
  status: string;
  toolName?: string;
  target?: string;
  action?: string;
  risk?: string;
  decisionBy?: string;
  resolvedAt?: string | number;
}

export interface TaskRunResultSnapshot extends TaskAssignment {
  taskId: string;
  taskStatus: string;
  title?: string;
  latestRun?: RunObservation & {
    error?: string;
    startedAt?: number;
    completedAt?: number;
    causalChain?: CausalChain;
  };
  evidences: TaskRunEvidenceSummary[];
  approvals: TaskRunApprovalSummary[];
}

export type ReviewReportVerdict = 'approved' | 'rejected' | 'change_requested';
export type ReportOutcomeValue = 'accepted' | 'rejected' | 'change_requested';

export interface SubmitReviewReportHostInput {
  taskId: string;
  reviewerRunId?: string;
  runId?: string;
  /** The Run submitting the report, whose output this counts as. */
  callerRunId?: string;
  reviewerAgentId: string;
  verdict: ReviewReportVerdict;
  reportOutcome: ReportOutcomeValue;
  summary: string;
  evidenceIds: string[];
  findings: string[];
  nextAction?: string;
  causalChain: CausalChain;
  storeContext?: StoreContext;
}

export interface SubmitReviewReportResult {
  reportId: string;
  taskId: string;
  runId?: string;
  verdict: ReviewReportVerdict;
  reportOutcome: ReportOutcomeValue;
  summary: string;
  evidenceIds: string[];
  findings: string[];
  nextAction?: string;
  createdAt?: string | number;
}

export interface SuperAgentToolHost {
  dispatchWorkerTask(input: DispatchWorkerTaskHostInput): Promise<DispatchWorkerTaskResult>;
  getTaskRunResult(input: GetTaskRunResultHostInput): Promise<TaskRunResultSnapshot>;
  submitReviewReport(input: SubmitReviewReportHostInput): Promise<SubmitReviewReportResult>;
  listTasks(input: ListTasksHostInput): Promise<ListTasksResult>;
  cancelTaskRun(input: CancelTaskRunHostInput): Promise<CancelTaskRunResult>;
}

export interface SuperAgentToolErrorPayload {
  ok: false;
  error: {
    code: CausalChainErrorCode | SuperAgentOrchestrationErrorCode | 'ABORTED';
    message: string;
    nextAgentId?: string;
    causalChain?: CausalChain;
    conflictingTaskId?: string;
    overlappingPaths?: string[];
    hint?: string;
    pendingDependencies?: string[];
    failedDependencies?: string[];
  };
}

export function normalizeTaskRefId(value: string): string {
  const trimmed = value.trim();
  const dataMarker = '/.data/task/';
  const markerIndex = trimmed.indexOf(dataMarker);
  if (markerIndex >= 0) {
    return trimmed.slice(markerIndex + dataMarker.length);
  }
  return trimmed.replace(/^task\//, '');
}

export function sameTaskRefId(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) {
    return false;
  }
  return left === right || normalizeTaskRefId(left) === normalizeTaskRefId(right);
}

export function normalizeOwnedPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new SuperAgentOrchestrationError(
      'INVALID_ARGUMENT',
      `ownedPaths entry must be a non-empty relative workspace path: ${JSON.stringify(raw)}`,
    );
  }
  if (trimmed.includes('\\')) {
    throw new SuperAgentOrchestrationError(
      'INVALID_ARGUMENT',
      `ownedPaths entry must use POSIX forward slashes and not backslashes: ${raw}`,
    );
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    throw new SuperAgentOrchestrationError(
      'INVALID_ARGUMENT',
      `ownedPaths entry must be a relative workspace path, not a URI or drive path: ${raw}`,
    );
  }
  if (trimmed.startsWith('/')) {
    throw new SuperAgentOrchestrationError(
      'INVALID_ARGUMENT',
      `ownedPaths entry must be a relative workspace path, not an absolute path: ${raw}`,
    );
  }
  if (/%(?:2e|2f|5c|25(?:2e|2f|5c))/i.test(trimmed)) {
    throw new SuperAgentOrchestrationError(
      'INVALID_ARGUMENT',
      `ownedPaths entry must not contain percent-encoded path traversal or separators: ${raw}`,
    );
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    throw new SuperAgentOrchestrationError(
      'INVALID_ARGUMENT',
      `ownedPaths entry contains malformed percent-encoding: ${raw}`,
    );
  }
  if (
    decoded.includes('\0')
    || decoded.includes('\\')
    || decoded.startsWith('/')
    || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(decoded)
  ) {
    throw new SuperAgentOrchestrationError(
      'INVALID_ARGUMENT',
      `ownedPaths entry must be a safe relative workspace path: ${raw}`,
    );
  }
  for (const seg of decoded.replace(/\/+$/u, '').split('/')) {
    if (seg === '.' || seg === '..') {
      throw new SuperAgentOrchestrationError(
        'INVALID_ARGUMENT',
        `ownedPaths entry must not contain dot segments ("." or ".."): ${raw}`,
      );
    }
  }

  const withoutTrailingSlash = trimmed.replace(/\/+$/u, '');
  const cleanSegments: string[] = [];
  for (const segment of withoutTrailingSlash.split('/')) {
    if (!segment) {
      continue;
    }
    if (segment === '.' || segment === '..') {
      throw new SuperAgentOrchestrationError(
        'INVALID_ARGUMENT',
        `ownedPaths entry must not contain dot segments ("." or ".."): ${raw}`,
      );
    }
    cleanSegments.push(segment);
  }
  if (cleanSegments.length === 0) {
    throw new SuperAgentOrchestrationError(
      'INVALID_ARGUMENT',
      `ownedPaths entry must identify a concrete relative workspace path: ${raw}`,
    );
  }
  return cleanSegments.join('/');
}

export function normalizeOwnedPaths(values: unknown): string[] | undefined {
  if (values === undefined) {
    return undefined;
  }
  if (!Array.isArray(values)) {
    throw new SuperAgentOrchestrationError(
      'INVALID_ARGUMENT',
      'ownedPaths must be an array of relative workspace path strings',
    );
  }
  if (values.length === 0) {
    return undefined;
  }
  const normalized: string[] = [];
  for (const item of values) {
    if (typeof item !== 'string') {
      throw new SuperAgentOrchestrationError(
        'INVALID_ARGUMENT',
        'ownedPaths entries must be strings',
      );
    }
    normalized.push(normalizeOwnedPath(item));
  }
  return Array.from(new Set(normalized));
}

export function doOwnedPathsOverlap(pathA: string, pathB: string): boolean {
  const a = normalizeOwnedPath(pathA);
  const b = normalizeOwnedPath(pathB);
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export function findOverlappingOwnedPaths(requestedPaths: string[], existingPaths: string[]): string[] {
  const overlapping: string[] = [];
  for (const requested of requestedPaths) {
    if (existingPaths.some((existing) => doOwnedPathsOverlap(requested, existing))) {
      overlapping.push(requested);
    }
  }
  return Array.from(new Set(overlapping));
}

export function mapReviewVerdictToReportOutcome(verdict: ReviewReportVerdict): ReportOutcomeValue {
  if (verdict === 'approved') {
    return 'accepted';
  }
  return verdict;
}

function clampBudgetLimit(parentLimit: number | undefined, requestedLimit: number | undefined): number | undefined {
  const validParent = typeof parentLimit === 'number' && Number.isFinite(parentLimit) && parentLimit > 0
    ? parentLimit
    : undefined;
  const validRequested = typeof requestedLimit === 'number' && Number.isFinite(requestedLimit) && requestedLimit > 0
    ? requestedLimit
    : undefined;
  if (validParent !== undefined && validRequested !== undefined) {
    return Math.min(validParent, validRequested);
  }
  return validParent ?? validRequested;
}

export function clampInheritedBudget(
  parent?: SuperAgentBudgetLimits,
  requested?: SuperAgentBudgetLimits,
): SuperAgentBudgetLimits | undefined {
  const maxRuns = clampBudgetLimit(parent?.maxRuns, requested?.maxRuns);
  const maxTokens = clampBudgetLimit(parent?.maxTokens, requested?.maxTokens);
  const maxDurationMs = clampBudgetLimit(parent?.maxDurationMs, requested?.maxDurationMs);
  const maxCostUsd = clampBudgetLimit(parent?.maxCostUsd, requested?.maxCostUsd);
  const result: SuperAgentBudgetLimits = {
    ...(maxRuns !== undefined ? { maxRuns: Math.floor(maxRuns) } : {}),
    ...(maxTokens !== undefined ? { maxTokens: Math.floor(maxTokens) } : {}),
    ...(maxDurationMs !== undefined ? { maxDurationMs: Math.floor(maxDurationMs) } : {}),
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
  };
  return Object.keys(result).length > 0 ? result : undefined;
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

function jsonToolResult<T>(payload: T): { content: Array<{ type: 'text'; text: string }>; details: T } {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    details: payload,
  };
}

function structuredToolError(
  code: SuperAgentToolErrorPayload['error']['code'],
  message: string,
  extra: {
    nextAgentId?: string;
    causalChain?: CausalChain;
    conflictingTaskId?: string;
    overlappingPaths?: string[];
    hint?: string;
    pendingDependencies?: string[];
    failedDependencies?: string[];
  } = {},
) {
  const payload: SuperAgentToolErrorPayload = {
    ok: false,
    error: {
      code,
      message,
      ...(extra.nextAgentId ? { nextAgentId: extra.nextAgentId } : {}),
      ...(extra.causalChain ? { causalChain: extra.causalChain } : {}),
      ...(extra.conflictingTaskId ? { conflictingTaskId: extra.conflictingTaskId } : {}),
      ...(extra.overlappingPaths ? { overlappingPaths: extra.overlappingPaths } : {}),
      ...(extra.hint ? { hint: extra.hint } : {}),
      ...(extra.pendingDependencies ? { pendingDependencies: extra.pendingDependencies } : {}),
      ...(extra.failedDependencies ? { failedDependencies: extra.failedDependencies } : {}),
    },
  };
  return jsonToolResult(payload);
}

const VALID_LIST_TASKS_STATUSES = new Set<SuperAgentListTasksStatusFilter>([
  'all',
  'active',
  'running',
  'completed',
  'failed',
  'cancelled',
]);
export const DEFAULT_LIST_TASKS_LIMIT = 20;
export const MAX_LIST_TASKS_LIMIT = 50;

/**
 * Create Pi ToolDefinitions for SuperAgent orchestration.
 *
 * Hard invariant:
 * - Only `role === 'superagent'` receives orchestration tools.
 * - `role === 'worker'` (default) ALWAYS receives `[]`.
 * - `dispatch_worker_task` enforces fail-closed causal-chain hop & cycle checks
 *   at the tool boundary before calling the host, and strips all orchestration
 *   tools from any dispatched worker.
 */
export function createSuperAgentCustomTools(
  host: SuperAgentToolHost,
  ctx: SuperAgentToolContext,
): PiCustomToolDefinition[] {
  if (ctx.role !== 'superagent') {
    return [];
  }

  const dispatchWorkerTaskTool: PiCustomToolDefinition = {
    name: SUPERAGENT_DISPATCH_WORKER_TASK_TOOL,
    label: 'Dispatch worker task',
    description:
      'Create and dispatch an isolated worker Task/Run for a single well-scoped unit of work. ' +
      'Supports disjoint ownedPaths concurrency guards, dependsOnTaskIds scheduling, and supersedesTaskId replacement. ' +
      'Propagates the non-washable causal chain and inherited budget ceiling. Workers never receive orchestration tools.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['instruction'],
      properties: {
        workKey: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          pattern: '^[A-Za-z0-9_-]{1,128}$',
          description: 'Stable key unique within the parent task, required for managed dispatch. Reuse it for retries; use a new key with supersedesTaskId for rework. Never derive it from Run IDs or instructions or generate it automatically.',
        },
        title: {
          type: 'string',
          minLength: 1,
          description: 'Short human-readable title for the worker task.',
        },
        instruction: {
          type: 'string',
          minLength: 1,
          description: 'Clear, self-contained execution instruction for the isolated worker.',
        },
        targetAgentId: {
          type: 'string',
          minLength: 1,
          description: 'Identifier of the target worker agent (for example "worker-coder" or "worker-research"). Defaults to "worker".',
        },
        workspace: {
          type: 'string',
          minLength: 1,
          description: 'Optional workspace reference URI. Defaults to the current SuperAgent workspace.',
        },
        contextRefs: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: 'Minimal list of Pod/file URIs or Spec references needed by the worker.',
        },
        ownedPaths: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: 'Optional relative workspace paths owned by this worker (for example ["modules/a.md"] or ["src/auth/"]). Checked for overlap against active sibling workers in the same workspace.',
        },
        dependsOnTaskIds: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: 'Optional prerequisite Task IDs that must already be completed before dispatching this worker.',
        },
        supersedesTaskId: {
          type: 'string',
          minLength: 1,
          description: 'Optional existing Task ID replaced by this worker. The host cancels and marks the superseded task first, then links supersededByTaskId.',
        },
        allowedTools: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: 'Optional minimal tool allowlist for the worker (orchestration tools are always excluded).',
        },
        disallowedTools: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: 'Optional additional disallowed tools for the worker.',
        },
        model: {
          type: 'string',
          minLength: 1,
          description: 'Optional model override for the worker.',
        },
        runner: {
          type: 'string',
          minLength: 1,
          description: 'Optional runner binding (for example "pi:pi").',
        },
        notifyOnFinish: {
          type: 'boolean',
          description: 'When true (default), emit a controlled xpod/run.finished wake to SuperAgent when the worker terminates.',
        },
        budget: {
          type: 'object',
          additionalProperties: false,
          properties: {
            maxRuns: { type: 'integer', minimum: 1 },
            maxTokens: { type: 'integer', minimum: 1 },
            maxDurationMs: { type: 'integer', minimum: 1 },
            maxCostUsd: { type: 'number', minimum: 0 },
          },
          description: 'Optional tighter budget ceiling for the child worker (never exceeds parent budget).',
        },
      },
    } as unknown as PiCustomToolDefinition['parameters'],
    execute: async (_toolCallId, rawParams, signal) => {
      if (signal?.aborted) {
        return structuredToolError('ABORTED', 'Run aborted before dispatching worker task');
      }
      const params = (rawParams ?? {}) as {
        workKey?: string;
        title?: string;
        instruction?: string;
        targetAgentId?: string;
        workspace?: string;
        contextRefs?: string[];
        ownedPaths?: unknown;
        dependsOnTaskIds?: string[];
        supersedesTaskId?: string;
        allowedTools?: string[];
        disallowedTools?: string[];
        model?: string;
        runner?: string;
        notifyOnFinish?: boolean;
        budget?: SuperAgentBudgetLimits;
      };

      const instruction = typeof params.instruction === 'string' ? params.instruction.trim() : '';
      if (!instruction) {
        return structuredToolError('INVALID_ARGUMENT', 'instruction must be a non-empty string');
      }

      const workKey = params.workKey;
      // The strict end assertion also rejects trailing newlines, unlike a bare $.
      if (workKey !== undefined && (
        typeof workKey !== 'string' || !/^[A-Za-z0-9_-]{1,128}(?![\s\S])/u.test(workKey)
      )) {
        return structuredToolError('INVALID_ARGUMENT', 'workKey must contain 1–128 ASCII letters, digits, underscores or hyphens');
      }

      const workspace = params.workspace?.trim() || ctx.workspace;
      if (!isWorkspaceRef(workspace)) {
        return structuredToolError('INVALID_ARGUMENT', `Invalid workspace reference: ${String(workspace)}`);
      }

      let ownedPaths: string[] | undefined;
      try {
        ownedPaths = normalizeOwnedPaths(params.ownedPaths);
      } catch (error) {
        if (error instanceof SuperAgentOrchestrationError) {
          return structuredToolError(error.code, error.message, error.details);
        }
        throw error;
      }

      const dependsOnTaskIds = normalizeStringList(params.dependsOnTaskIds);
      const supersedesTaskId = typeof params.supersedesTaskId === 'string' && params.supersedesTaskId.trim().length > 0
        ? params.supersedesTaskId.trim()
        : undefined;
      if (supersedesTaskId && ctx.taskId && sameTaskRefId(supersedesTaskId, ctx.taskId)) {
        return structuredToolError(
          'SELF_CANCELLATION_FORBIDDEN',
          'Cannot supersede or cancel the currently executing SuperAgent task',
        );
      }

      const targetAgentId = params.targetAgentId?.trim() || 'worker';
      let nextCausalChain: CausalChain;
      try {
        nextCausalChain = advanceCausalChain(ctx.causalChain, targetAgentId, {
          parentRunId: ctx.runId,
          parentTaskId: ctx.taskId,
          maxVisitsPerAgent: DEFAULT_CAUSAL_CHAIN_MAX_VISITS_PER_AGENT,
        });
      } catch (error) {
        if (error instanceof CausalChainError) {
          return structuredToolError(error.code, error.message, {
            nextAgentId: targetAgentId,
            causalChain: ctx.causalChain,
          });
        }
        throw error;
      }

      const sanitizedAllowed = normalizeStringList(params.allowedTools)?.filter(
        (tool) => !SUPERAGENT_ORCHESTRATION_TOOL_NAMES.has(tool.toLowerCase()),
      );
      const sanitizedDisallowed = Array.from(new Set([
        ...(normalizeStringList(params.disallowedTools) ?? []),
        ...SUPERAGENT_ORCHESTRATION_TOOL_NAMES,
      ]));

      const inheritedBudget = clampInheritedBudget(ctx.budget, params.budget);

      try {
        const result = await host.dispatchWorkerTask({
          ...(workKey !== undefined ? { workKey } : {}),
          title: params.title?.trim() || undefined,
          instruction,
          targetAgentId,
          workspace,
          contextRefs: normalizeStringList(params.contextRefs),
          ...(ownedPaths ? { ownedPaths } : {}),
          ...(dependsOnTaskIds ? { dependsOnTaskIds } : {}),
          ...(supersedesTaskId ? { supersedesTaskId } : {}),
          allowedTools: sanitizedAllowed && sanitizedAllowed.length > 0 ? sanitizedAllowed : undefined,
          disallowedTools: sanitizedDisallowed,
          model: params.model?.trim() || undefined,
          runner: params.runner?.trim() || undefined,
          agentRole: 'worker',
          parentTaskId: ctx.taskId,
          parentRunId: ctx.runId,
          parentThreadId: ctx.threadId,
          notifyAgentId: params.notifyOnFinish === false ? undefined : ctx.agentId,
          causalChain: nextCausalChain,
          budget: inheritedBudget,
          storeContext: ctx.storeContext,
        });
        return jsonToolResult({ ok: true as const, ...result });
      } catch (error) {
        if (error instanceof CausalChainError) {
          return structuredToolError(error.code, error.message, {
            nextAgentId: error.nextAgentId ?? targetAgentId,
            causalChain: nextCausalChain,
          });
        }
        if (error instanceof SuperAgentOrchestrationError) {
          return structuredToolError(error.code, error.message, error.details);
        }
        throw error;
      }
    },
  };

  const getTaskRunResultTool: PiCustomToolDefinition = {
    name: SUPERAGENT_GET_TASK_RUN_RESULT_TOOL,
    label: 'Get task run result',
    description:
      'Read the selected or latest Run, its device receipt, recorded heartbeat, output, Evidence and Approval status. Missing heartbeats do not establish failure.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['taskId'],
      properties: {
        taskId: {
          type: 'string',
          minLength: 1,
          description: 'Task resource identifier to inspect.',
        },
        runId: {
          type: 'string',
          minLength: 1,
          description: 'Optional specific Run resource identifier under the task.',
        },
        includeSteps: {
          type: 'boolean',
          description: 'Optional hint requesting detailed run step context when supported by the host.',
        },
      },
    } as unknown as PiCustomToolDefinition['parameters'],
    execute: async (_toolCallId, rawParams, signal) => {
      if (signal?.aborted) {
        return structuredToolError('ABORTED', 'Run aborted before querying task result');
      }
      const params = (rawParams ?? {}) as {
        taskId?: string;
        runId?: string;
        includeSteps?: boolean;
      };
      const taskId = typeof params.taskId === 'string' ? params.taskId.trim() : '';
      if (!taskId) {
        return structuredToolError('INVALID_ARGUMENT', 'taskId must be a non-empty string');
      }
      const snapshot = await host.getTaskRunResult({
        taskId,
        runId: params.runId?.trim() || undefined,
        includeSteps: params.includeSteps === true,
        storeContext: ctx.storeContext,
      });
      return jsonToolResult({ ok: true as const, ...snapshot });
    },
  };

  const submitReviewReportTool: PiCustomToolDefinition = {
    name: SUPERAGENT_SUBMIT_REVIEW_REPORT_TOOL,
    label: 'Submit review report',
    description:
      'Submit a structured verification Report for a reviewed worker task with verdict, summary, evidence references, findings, and recommended next action.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['taskId', 'runId', 'reviewerRunId', 'evidenceIds', 'verdict', 'summary'],
      properties: {
        taskId: {
          type: 'string',
          minLength: 1,
          description: 'Task resource identifier being reviewed.',
        },
        runId: {
          type: 'string',
          minLength: 1,
          description: 'Terminal Worker Run being reviewed.',
        },
        reviewerRunId: {
          type: 'string',
          minLength: 1,
          description: 'Different Worker Run that submitted the independent opinion.',
        },
        verdict: {
          type: 'string',
          enum: ['approved', 'rejected', 'change_requested'],
          description: 'Independent review verdict.',
        },
        summary: {
          type: 'string',
          minLength: 1,
          description: 'Concise factual summary of the verification outcome.',
        },
        evidenceIds: {
          type: 'array',
          minItems: 1,
          items: { type: 'string', minLength: 1 },
          description: 'Referenced Evidence resource identifiers supporting this verdict.',
        },
        findings: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: 'Concrete verification findings, gaps, or risks discovered during review.',
        },
        nextAction: {
          type: 'string',
          minLength: 1,
          description: 'Recommended next step (for example "deliver_to_user", "rework_worker", or "escalate_to_human").',
        },
      },
    } as unknown as PiCustomToolDefinition['parameters'],
    execute: async (_toolCallId, rawParams, signal) => {
      if (signal?.aborted) {
        return structuredToolError('ABORTED', 'Run aborted before submitting review report');
      }
      const params = (rawParams ?? {}) as {
        taskId?: string;
        runId?: string;
        reviewerRunId?: string;
        verdict?: ReviewReportVerdict;
        summary?: string;
        evidenceIds?: string[];
        findings?: string[];
        nextAction?: string;
      };
      const taskId = typeof params.taskId === 'string' ? params.taskId.trim() : '';
      const summary = typeof params.summary === 'string' ? params.summary.trim() : '';
      const verdict = params.verdict;
      if (!taskId) {
        return structuredToolError('INVALID_ARGUMENT', 'taskId must be a non-empty string');
      }
      if (verdict !== 'approved' && verdict !== 'rejected' && verdict !== 'change_requested') {
        return structuredToolError(
          'INVALID_ARGUMENT',
          'verdict must be one of "approved", "rejected", or "change_requested"',
        );
      }
      if (!summary) {
        return structuredToolError('INVALID_ARGUMENT', 'summary must be a non-empty string');
      }

      const reviewerRunId = typeof params.reviewerRunId === 'string' ? params.reviewerRunId.trim() : '';
      const evidenceIds = normalizeStringList(params.evidenceIds) ?? [];
      if (typeof params.runId !== 'string' || !params.runId.trim() || !reviewerRunId ||
          reviewerRunId === params.runId.trim() || !evidenceIds.length) {
        return structuredToolError('INVALID_ARGUMENT', 'A target Run, distinct reviewer Run and non-empty evidence are required');
      }
      const reportOutcome = mapReviewVerdictToReportOutcome(verdict);
      const result = await host.submitReviewReport({
        taskId,
        runId: params.runId.trim(),
        reviewerRunId,
        callerRunId: ctx.runId,
        reviewerAgentId: ctx.agentId,
        verdict,
        reportOutcome,
        summary,
        evidenceIds,
        findings: normalizeStringList(params.findings) ?? [],
        nextAction: params.nextAction?.trim() || undefined,
        causalChain: ctx.causalChain,
        storeContext: ctx.storeContext,
      });
      return jsonToolResult({ ok: true as const, ...result });
    },
  };

  const listTasksTool: PiCustomToolDefinition = {
    name: SUPERAGENT_LIST_TASKS_TOOL,
    label: 'List tasks',
    description:
      'Read task assignments, work keys, owned paths, dependencies, supersession, latest Run observations and Task-wide evidence/report counts. Assignment alone does not confirm execution.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        parentTaskId: {
          type: 'string',
          minLength: 1,
          description: 'Optional parent Task resource identifier to filter child tasks.',
        },
        status: {
          type: 'string',
          enum: ['all', 'active', 'running', 'completed', 'failed', 'cancelled'],
          description: 'Optional status filter. Defaults to "all".',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_LIST_TASKS_LIMIT,
          description: `Maximum number of tasks to return (default ${DEFAULT_LIST_TASKS_LIMIT}, max ${MAX_LIST_TASKS_LIMIT}).`,
        },
      },
    } as unknown as PiCustomToolDefinition['parameters'],
    execute: async (_toolCallId, rawParams, signal) => {
      if (signal?.aborted) {
        return structuredToolError('ABORTED', 'Run aborted before listing tasks');
      }
      const params = (rawParams ?? {}) as {
        parentTaskId?: string;
        status?: SuperAgentListTasksStatusFilter;
        limit?: number;
      };
      const status = params.status ?? 'all';
      if (!VALID_LIST_TASKS_STATUSES.has(status)) {
        return structuredToolError(
          'INVALID_ARGUMENT',
          'status must be one of "all", "active", "running", "completed", "failed", or "cancelled"',
        );
      }
      let limit = DEFAULT_LIST_TASKS_LIMIT;
      if (params.limit !== undefined) {
        if (typeof params.limit !== 'number' || !Number.isFinite(params.limit) || params.limit < 1) {
          return structuredToolError('INVALID_ARGUMENT', 'limit must be a positive integer');
        }
        limit = Math.min(Math.floor(params.limit), MAX_LIST_TASKS_LIMIT);
      }
      const result = await host.listTasks({
        parentTaskId: typeof params.parentTaskId === 'string' && params.parentTaskId.trim().length > 0
          ? params.parentTaskId.trim()
          : undefined,
        status,
        limit,
        storeContext: ctx.storeContext,
      });
      return jsonToolResult({ ok: true as const, ...result });
    },
  };

  const cancelTaskRunTool: PiCustomToolDefinition = {
    name: SUPERAGENT_CANCEL_TASK_RUN_TOOL,
    label: 'Cancel task run',
    description:
      'Cancel an in-flight or waiting worker task/run and mark it superseded when requirements change or are corrected. ' +
      'Idempotent on already terminal tasks. Never cancels the currently executing SuperAgent task/run.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['taskId', 'reason'],
      properties: {
        taskId: {
          type: 'string',
          minLength: 1,
          description: 'Target Task resource identifier to cancel and mark superseded.',
        },
        reason: {
          type: 'string',
          minLength: 1,
          description: 'Concise factual reason why this task is being cancelled or superseded.',
        },
        supersededByTaskId: {
          type: 'string',
          minLength: 1,
          description: 'Optional replacement Task resource identifier that supersedes this task.',
        },
      },
    } as unknown as PiCustomToolDefinition['parameters'],
    execute: async (_toolCallId, rawParams, signal) => {
      if (signal?.aborted) {
        return structuredToolError('ABORTED', 'Run aborted before cancelling task run');
      }
      const params = (rawParams ?? {}) as {
        taskId?: string;
        reason?: string;
        supersededByTaskId?: string;
      };
      const taskId = typeof params.taskId === 'string' ? params.taskId.trim() : '';
      const reason = typeof params.reason === 'string' ? params.reason.trim() : '';
      if (!taskId) {
        return structuredToolError('INVALID_ARGUMENT', 'taskId must be a non-empty string');
      }
      if (!reason) {
        return structuredToolError('INVALID_ARGUMENT', 'reason must be a non-empty string');
      }
      if (ctx.taskId && sameTaskRefId(taskId, ctx.taskId)) {
        return structuredToolError(
          'SELF_CANCELLATION_FORBIDDEN',
          'Cannot cancel the currently executing SuperAgent task/run',
        );
      }
      try {
        const result = await host.cancelTaskRun({
          taskId,
          reason,
          supersededByTaskId: typeof params.supersededByTaskId === 'string' && params.supersededByTaskId.trim().length > 0
            ? params.supersededByTaskId.trim()
            : undefined,
          callerRunId: ctx.runId,
          callerTaskId: ctx.taskId,
          callerThreadId: ctx.threadId,
          storeContext: ctx.storeContext,
        });
        return jsonToolResult({ ok: true as const, ...result });
      } catch (error) {
        if (error instanceof SuperAgentOrchestrationError) {
          return structuredToolError(error.code, error.message, error.details);
        }
        throw error;
      }
    },
  };

  return [
    dispatchWorkerTaskTool,
    getTaskRunResultTool,
    submitReviewReportTool,
    listTasksTool,
    cancelTaskRunTool,
  ];
}

/**
 * Convenience adapter that wires `SuperAgentToolHost` into `PiAgentRuntimeDriverOptions.resolveCustomTools`.
 */
export function createSuperAgentCustomToolsResolver(
  host: SuperAgentToolHost,
  options: {
    resolveBudget?: (input: Parameters<CustomToolsResolver>[0]['input']) => SuperAgentBudgetLimits | undefined;
    resolveTaskId?: (input: Parameters<CustomToolsResolver>[0]['input']) => string | undefined;
  } = {},
): CustomToolsResolver {
  return ({ input, role }) => {
    if (role !== 'superagent') {
      return [];
    }
    const agentId = input.config.agentConfig?.id?.trim() || 'superagent';
    const causalChain = input.causalChain ?? createRootCausalChain({
      rootTriggerId: input.runId,
      agentId,
    });
    return createSuperAgentCustomTools(host, {
      role,
      agentId,
      runId: input.runId,
      threadId: input.threadId,
      taskId: options.resolveTaskId?.(input),
      workspace: input.config.workspace,
      causalChain,
      budget: options.resolveBudget?.(input),
      storeContext: input.context,
    });
  };
}
