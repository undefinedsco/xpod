import type { StoreContext } from '../chatkit/store';
import { nowTimestamp } from '../chatkit/types';
import type { WorkspaceRef } from '../workspace/types';
import type { AgentRuntimeConfig } from './AgentRuntimeTypes';
import {
  advanceCausalChain,
  CausalChainError,
  DEFAULT_CAUSAL_CHAIN_MAX_HOPS,
  readCausalChain,
  type CausalChain,
} from './CausalChain';
import type {
  RunFinishedCallback,
  RunFinishedEventData,
  TerminalRunStatus,
} from './RunExecutionBackend';
import { resolveRunAuthBindingId, type RunRecordData } from './store';

const MAX_OUTPUT_SUMMARY_LENGTH = 4000;

export interface ReverseWakeRequest {
  targetAgentId: string;
  sourceRunId: string;
  sourceTaskId?: string;
  sourceAgentId: string;
  sourceStatus: TerminalRunStatus;
  parentTaskId?: string;
  parentRunId?: string;
  threadId: string;
  workspace: WorkspaceRef;
  outputSummary?: string;
  error?: string;
  causalChain: CausalChain;
  reviewPrompt: string;
}

export type ReverseWakeDecision =
  | { shouldWake: false; blocked: false; reason: 'no_wake_target' }
  | { shouldWake: false; blocked: true; reason: 'causal_chain_blocked'; error: CausalChainError }
  | { shouldWake: true; blocked: false; request: ReverseWakeRequest };

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function truncateSummary(text: string | undefined): string | undefined {
  if (!text) {
    return undefined;
  }
  const trimmed = text.trim();
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.length <= MAX_OUTPUT_SUMMARY_LENGTH) {
    return trimmed;
  }
  return `${trimmed.slice(0, MAX_OUTPUT_SUMMARY_LENGTH)}...`;
}

export function buildRunFinishedEvent(input: {
  run: RunRecordData;
  status: TerminalRunStatus;
  outputSummary?: string;
  error?: string;
  agentId?: string;
  taskMetadata?: Record<string, unknown>;
  context?: StoreContext;
}): RunFinishedEventData {
  const { run, status, taskMetadata, context } = input;
  const runMeta = run.metadata ?? {};
  const runtimeConfig = runMeta.runtimeConfig as AgentRuntimeConfig | undefined;

  let causalChain: CausalChain | undefined;
  const rawChain = runMeta.causalChain ?? taskMetadata?.causalChain;
  if (rawChain !== undefined) {
    causalChain = readCausalChain(rawChain);
  }

  const agentId = nonEmptyString(input.agentId)
    ?? nonEmptyString(runMeta.agentId)
    ?? nonEmptyString(runtimeConfig?.agentConfig?.id)
    ?? nonEmptyString(taskMetadata?.agentId)
    ?? nonEmptyString(run.runner)
    ?? 'worker';

  const parentTaskId = nonEmptyString(runMeta.parentTaskId)
    ?? nonEmptyString(taskMetadata?.parentTaskId)
    ?? causalChain?.parentTaskId;
  const parentRunId = nonEmptyString(runMeta.parentRunId)
    ?? nonEmptyString(taskMetadata?.parentRunId)
    ?? causalChain?.parentRunId;
  const notifyAgentId = nonEmptyString(runMeta.notifyAgentId)
    ?? nonEmptyString(taskMetadata?.notifyAgentId);

  const threadId = nonEmptyString(runMeta.threadId) ?? run.thread;
  const taskId = nonEmptyString(run.task) ?? nonEmptyString(runMeta.taskId);
  const authBindingId = resolveRunAuthBindingId(run);
  const auth = context?.auth as { type?: unknown; webId?: unknown } | undefined;
  const webId = auth?.type === 'solid' && typeof auth.webId === 'string' ? auth.webId : undefined;
  const outputSummary = truncateSummary(input.outputSummary) ?? truncateSummary(input.error ?? run.error);

  return {
    runId: run.id,
    ...(taskId ? { taskId } : {}),
    ...(parentTaskId ? { parentTaskId } : {}),
    ...(parentRunId ? { parentRunId } : {}),
    threadId,
    status,
    agentId,
    ...(notifyAgentId ? { notifyAgentId } : {}),
    ...(causalChain ? { causalChain } : {}),
    ...(outputSummary ? { outputSummary } : {}),
    ...(input.error ?? run.error ? { error: input.error ?? run.error } : {}),
    workspace: run.workspace,
    ...(authBindingId ? { authBindingId } : {}),
    ...(webId ? { webId } : {}),
    finishedAt: run.completedAt ?? nowTimestamp(),
  };
}

export function prepareReverseWakeFromRunFinished(event: RunFinishedEventData): ReverseWakeDecision {
  const explicitNotify = nonEmptyString(event.notifyAgentId);
  const targetAgentId = explicitNotify
    ?? (event.parentTaskId && event.agentId.trim().toLowerCase() !== 'superagent' ? 'superagent' : undefined);

  if (!targetAgentId) {
    return { shouldWake: false, blocked: false, reason: 'no_wake_target' };
  }

  const baseChain: CausalChain = event.causalChain ?? {
    rootTriggerId: event.parentRunId ?? event.parentTaskId ?? event.runId,
    hopCount: 1,
    maxHops: DEFAULT_CAUSAL_CHAIN_MAX_HOPS,
    visitedAgents: [targetAgentId, event.agentId],
    ...(event.parentRunId ? { parentRunId: event.parentRunId } : {}),
    ...(event.parentTaskId ? { parentTaskId: event.parentTaskId } : {}),
  };

  let nextCausalChain: CausalChain;
  try {
    nextCausalChain = advanceCausalChain(baseChain, targetAgentId, {
      parentRunId: event.runId,
      parentTaskId: event.taskId ?? event.parentTaskId,
    });
  } catch (error) {
    if (error instanceof CausalChainError) {
      return {
        shouldWake: false,
        blocked: true,
        reason: 'causal_chain_blocked',
        error,
      };
    }
    throw error;
  }

  const taskRef = event.taskId ?? event.runId;
  const summaryLine = event.outputSummary ? `\nOutput summary: ${event.outputSummary}` : '';
  const errorLine = event.error ? `\nError: ${event.error}` : '';
  const reviewPrompt =
    `Worker agent "${event.agentId}" finished task "${taskRef}" (run "${event.runId}") with status "${event.status}".` +
    `${summaryLine}${errorLine}\n` +
    'Inspect the worker result and Pod Evidence via bash (`xpod rdf sparql --schema` and `xpod rdf sparql --scope .data/ ...`), verify workspace artifacts with `read`, and request an independent reviewer. Only the current controller can use `xpod report submit` after a recorded opinion on this Run and its exact current evidence. A wake notification grants no authority.';

  return {
    shouldWake: true,
    blocked: false,
    request: {
      targetAgentId,
      sourceRunId: event.runId,
      sourceTaskId: event.taskId,
      sourceAgentId: event.agentId,
      sourceStatus: event.status,
      parentTaskId: event.parentTaskId,
      parentRunId: event.parentRunId,
      threadId: event.threadId,
      workspace: event.workspace,
      outputSummary: event.outputSummary,
      error: event.error,
      causalChain: nextCausalChain,
      reviewPrompt,
    },
  };
}

export function createRunFinishedReverseWakeHandler<TContext = StoreContext>(options: {
  onWake: (request: ReverseWakeRequest, event: RunFinishedEventData, context: TContext) => void | Promise<void>;
  onBlocked?: (error: CausalChainError, event: RunFinishedEventData, context: TContext) => void | Promise<void>;
}): RunFinishedCallback<TContext> {
  return async (event, context) => {
    const decision = prepareReverseWakeFromRunFinished(event);
    if (decision.shouldWake) {
      await options.onWake(decision.request, event, context);
      return;
    }
    if (decision.blocked) {
      await options.onBlocked?.(decision.error, event, context);
    }
  };
}
