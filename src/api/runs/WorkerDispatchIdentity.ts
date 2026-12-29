import { createHash } from 'node:crypto';
import { generateTaskResourceId, isTaskResourceId } from '../tasks/store';
import {
  normalizeOwnedPaths, normalizeTaskRefId, SuperAgentOrchestrationError, type DispatchWorkerTaskHostInput,
} from './SuperAgentTools';

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function sorted(values?: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

/** A logical task owns its key across controller Runs. Wire IDs, timestamps,
 * session credentials and causal history must never be part of that identity. */
export function stableWorkerDispatch(input: DispatchWorkerTaskHostInput) {
  if (input.workKey === undefined) return undefined;
  const parent = normalizeTaskRefId(input.parentTaskId ?? '');
  if (!isTaskResourceId(parent) || typeof input.workKey !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(input.workKey)) {
    throw new SuperAgentOrchestrationError('INVALID_ARGUMENT', 'A stable dispatch requires a parent Task and a valid workKey');
  }
  const actionId = digest(['worker-dispatch-v1', parent, input.workKey]);
  // Hash the requested work separately so reuse with a different instruction,
  // placement or permission set is a conflict, never a second dispatch.
  const budget = input.budget;
  const request = [
    'worker-content-v1', input.targetAgentId, input.instruction, input.title?.trim() || undefined,
    input.workspace, input.executionDeviceId, input.runner, input.model, input.swarmRole, input.modelTier,
    input.contextRefs ?? [], sorted(normalizeOwnedPaths(input.ownedPaths)),
    sorted(input.dependsOnTaskIds?.map(normalizeTaskRefId)), input.supersedesTaskId && normalizeTaskRefId(input.supersedesTaskId),
    sorted(input.allowedTools), sorted(input.disallowedTools),
    budget?.maxRuns, budget?.maxTokens, budget?.maxDurationMs, budget?.maxCostUsd,
    input.notifyAgentId, input.waitForCompletion ?? false,
  ];
  return { actionId, digest: digest(request), workKey: input.workKey,
    taskId: generateTaskResourceId({ key: `task_${actionId}` }) };
}
