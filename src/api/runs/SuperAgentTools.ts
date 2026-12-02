import type { StoreContext } from '../chatkit/store';
import { isWorkspaceRef, type WorkspaceRef } from '../workspace/types';
import type { AgentRole } from './AgentRuntimeTypes';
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

export const SUPERAGENT_ORCHESTRATION_TOOL_NAMES = new Set<string>([
  SUPERAGENT_DISPATCH_WORKER_TASK_TOOL,
  SUPERAGENT_GET_TASK_RUN_RESULT_TOOL,
  SUPERAGENT_SUBMIT_REVIEW_REPORT_TOOL,
]);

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
  title?: string;
  instruction: string;
  targetAgentId: string;
  workspace: WorkspaceRef;
  contextRefs?: string[];
  allowedTools?: string[];
  disallowedTools?: string[];
  model?: string;
  runner?: string;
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
  runId?: string;
  threadId?: string;
  status: string;
  targetAgentId: string;
  causalChain: CausalChain;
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

export interface TaskRunResultSnapshot {
  taskId: string;
  taskStatus: string;
  title?: string;
  latestRun?: {
    runId: string;
    status: string;
    outputSummary?: string;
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
  runId?: string;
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
}

export interface SuperAgentToolErrorPayload {
  ok: false;
  error: {
    code: CausalChainErrorCode | 'INVALID_ARGUMENT' | 'ABORTED';
    message: string;
    nextAgentId?: string;
    causalChain?: CausalChain;
  };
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
  extra: { nextAgentId?: string; causalChain?: CausalChain } = {},
) {
  const payload: SuperAgentToolErrorPayload = {
    ok: false,
    error: {
      code,
      message,
      ...(extra.nextAgentId ? { nextAgentId: extra.nextAgentId } : {}),
      ...(extra.causalChain ? { causalChain: extra.causalChain } : {}),
    },
  };
  return jsonToolResult(payload);
}

/**
 * Create Pi ToolDefinitions for SuperAgent orchestration.
 *
 * Hard invariant:
 * - Only `role === 'superagent'` receives orchestration tools.
 * - `role === 'worker'` (default) ALWAYS receives `[]`.
 * - `dispatch_worker_task` enforces fail-closed causal-chain hop & cycle checks
 *   at the tool boundary before calling the host, and strips dispatch tools
 *   from any dispatched worker.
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
      'Propagates the non-washable causal chain and inherited budget ceiling. Workers never receive task dispatch tools.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['instruction'],
      properties: {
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
        allowedTools: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: 'Optional minimal tool allowlist for the worker (dispatch tools are always excluded).',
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
        title?: string;
        instruction?: string;
        targetAgentId?: string;
        workspace?: string;
        contextRefs?: string[];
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

      const workspace = params.workspace?.trim() || ctx.workspace;
      if (!isWorkspaceRef(workspace)) {
        return structuredToolError('INVALID_ARGUMENT', `Invalid workspace reference: ${String(workspace)}`);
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
        SUPERAGENT_DISPATCH_WORKER_TASK_TOOL,
      ]));

      const inheritedBudget = clampInheritedBudget(ctx.budget, params.budget);

      try {
        const result = await host.dispatchWorkerTask({
          title: params.title?.trim() || undefined,
          instruction,
          targetAgentId,
          workspace,
          contextRefs: normalizeStringList(params.contextRefs),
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
        throw error;
      }
    },
  };

  const getTaskRunResultTool: PiCustomToolDefinition = {
    name: SUPERAGENT_GET_TASK_RUN_RESULT_TOOL,
    label: 'Get task run result',
    description:
      'Read-only query of a child task status, its latest Run output summary, associated Evidence records, and Approval status.',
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
      required: ['taskId', 'verdict', 'summary'],
      properties: {
        taskId: {
          type: 'string',
          minLength: 1,
          description: 'Task resource identifier being reviewed.',
        },
        runId: {
          type: 'string',
          minLength: 1,
          description: 'Optional Run resource identifier being reviewed.',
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

      const reportOutcome = mapReviewVerdictToReportOutcome(verdict);
      const result = await host.submitReviewReport({
        taskId,
        runId: params.runId?.trim() || undefined,
        reviewerAgentId: ctx.agentId,
        verdict,
        reportOutcome,
        summary,
        evidenceIds: normalizeStringList(params.evidenceIds) ?? [],
        findings: normalizeStringList(params.findings) ?? [],
        nextAction: params.nextAction?.trim() || undefined,
        causalChain: ctx.causalChain,
        storeContext: ctx.storeContext,
      });
      return jsonToolResult({ ok: true as const, ...result });
    },
  };

  return [dispatchWorkerTaskTool, getTaskRunResultTool, submitReviewReportTool];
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
