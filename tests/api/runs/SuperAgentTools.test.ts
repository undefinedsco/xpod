import { describe, expect, it, vi } from 'vitest';
import {
  advanceCausalChain,
  CausalChainError,
  createRootCausalChain,
} from '../../../src/api/runs/CausalChain';
import {
  clampInheritedBudget,
  createSuperAgentCustomTools,
  SUPERAGENT_DISPATCH_WORKER_TASK_TOOL,
  SUPERAGENT_GET_TASK_RUN_RESULT_TOOL,
  SUPERAGENT_SUBMIT_REVIEW_REPORT_TOOL,
  type SuperAgentToolHost,
} from '../../../src/api/runs/SuperAgentTools';

const WORKSPACE = 'file://localhost/tmp/xpod-superagent-tools';

function createMockHost(): SuperAgentToolHost {
  return {
    dispatchWorkerTask: vi.fn(async (input) => ({
      taskId: 'index.ttl#task_worker_1',
      runId: 'task/task_worker_1/2026/12/03/runs.ttl#run_worker_1',
      threadId: 'task/task_worker_1/index.ttl#thread_1',
      status: 'queued',
      targetAgentId: input.targetAgentId,
      causalChain: input.causalChain,
    })),
    getTaskRunResult: vi.fn(async (input) => ({
      taskId: input.taskId,
      taskStatus: 'completed',
      title: 'Implement feature',
      latestRun: {
        runId: input.runId ?? 'task/task_worker_1/2026/12/03/runs.ttl#run_worker_1',
        status: 'completed',
        outputSummary: 'All tests passed',
      },
      evidences: [
        {
          id: 'ev-1',
          evidenceKind: 'test',
          summary: 'vitest passed (12/12)',
          outcome: 'passed',
        },
      ],
      approvals: [
        {
          id: 'appr-1',
          status: 'approved',
          toolName: 'request_approval',
        },
      ],
    })),
    submitReviewReport: vi.fn(async (input) => ({
      reportId: 'report-1',
      taskId: input.taskId,
      runId: input.runId,
      verdict: input.verdict,
      reportOutcome: input.reportOutcome,
      summary: input.summary,
      evidenceIds: input.evidenceIds,
      findings: input.findings,
      nextAction: input.nextAction,
    })),
  };
}

describe('SuperAgentTools', () => {
  it('mounts exactly the 3 orchestration tools for superagent and never mounts any tool for worker', () => {
    const host = createMockHost();
    const causalChain = createRootCausalChain({
      rootTriggerId: 'trig-1',
      agentId: 'superagent',
    });

    const superagentTools = createSuperAgentCustomTools(host, {
      role: 'superagent',
      agentId: 'superagent',
      runId: 'run-root',
      threadId: 'thread-root',
      workspace: WORKSPACE,
      causalChain,
    });
    expect(superagentTools.map((tool) => tool.name)).toEqual([
      SUPERAGENT_DISPATCH_WORKER_TASK_TOOL,
      SUPERAGENT_GET_TASK_RUN_RESULT_TOOL,
      SUPERAGENT_SUBMIT_REVIEW_REPORT_TOOL,
    ]);

    const workerTools = createSuperAgentCustomTools(host, {
      role: 'worker',
      agentId: 'worker-1',
      runId: 'run-worker',
      threadId: 'thread-worker',
      workspace: WORKSPACE,
      causalChain,
    });
    expect(workerTools).toEqual([]);

    const defaultRoleTools = createSuperAgentCustomTools(host, {
      agentId: 'worker-default',
      runId: 'run-worker',
      threadId: 'thread-worker',
      workspace: WORKSPACE,
      causalChain,
    });
    expect(defaultRoleTools).toEqual([]);
  });

  it('executes dispatch_worker_task with causalChain propagation, inherited budget ceiling, and worker tool stripping', async () => {
    const host = createMockHost();
    const rootChain = createRootCausalChain({
      rootTriggerId: 'trig-dispatch',
      agentId: 'superagent',
      maxHops: 6,
    });
    const tools = createSuperAgentCustomTools(host, {
      role: 'superagent',
      agentId: 'superagent',
      runId: 'run-sa-1',
      threadId: 'thread-sa-1',
      taskId: 'index.ttl#task_sa_1',
      workspace: WORKSPACE,
      causalChain: rootChain,
      budget: { maxRuns: 5, maxTokens: 40_000, maxDurationMs: 60_000 },
    });

    const dispatchTool = tools.find((tool) => tool.name === SUPERAGENT_DISPATCH_WORKER_TASK_TOOL)!;
    const result = await dispatchTool.execute(
      'call-1',
      {
        title: 'Write unit tests',
        instruction: 'Add unit tests for parser edge cases',
        targetAgentId: 'worker-coder',
        allowedTools: ['read', 'edit', 'dispatch_worker_task', 'submit_review_report'],
        contextRefs: ['https://pod.test/alice/specs/parser.md'],
        model: 'coder-fast',
        budget: { maxRuns: 999, maxTokens: 20_000, maxDurationMs: 120_000 },
      },
      undefined,
      undefined,
      {} as any,
    );

    expect(host.dispatchWorkerTask).toHaveBeenCalledTimes(1);
    const dispatchArg = (host.dispatchWorkerTask as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(dispatchArg).toMatchObject({
      title: 'Write unit tests',
      instruction: 'Add unit tests for parser edge cases',
      targetAgentId: 'worker-coder',
      workspace: WORKSPACE,
      agentRole: 'worker',
      parentTaskId: 'index.ttl#task_sa_1',
      parentRunId: 'run-sa-1',
      parentThreadId: 'thread-sa-1',
      notifyAgentId: 'superagent',
      allowedTools: ['read', 'edit'],
      disallowedTools: ['dispatch_worker_task'],
      model: 'coder-fast',
      causalChain: {
        rootTriggerId: 'trig-dispatch',
        hopCount: 1,
        maxHops: 6,
        visitedAgents: ['superagent', 'worker-coder'],
        parentRunId: 'run-sa-1',
        parentTaskId: 'index.ttl#task_sa_1',
      },
      budget: {
        maxRuns: 5,
        maxTokens: 20_000,
        maxDurationMs: 60_000,
      },
    });
    expect(result.details).toMatchObject({
      ok: true,
      taskId: 'index.ttl#task_worker_1',
      targetAgentId: 'worker-coder',
    });
  });

  it('allows bounded same-worker rework (SuperAgent -> worker -> SuperAgent -> worker) and fails closed on maxHops, excessive re-entry, or self-trigger', async () => {
    const host = createMockHost();
    const atLimitChain = advanceCausalChain(
      advanceCausalChain(
        createRootCausalChain({ rootTriggerId: 'trig-limit', agentId: 'superagent', maxHops: 2 }),
        'worker-a',
      ),
      'superagent',
    );
    const limitTools = createSuperAgentCustomTools(host, {
      role: 'superagent',
      agentId: 'superagent',
      runId: 'run-sa-limit',
      threadId: 'thread-sa-limit',
      workspace: WORKSPACE,
      causalChain: atLimitChain,
    });
    const limitDispatch = limitTools.find((tool) => tool.name === SUPERAGENT_DISPATCH_WORKER_TASK_TOOL)!;
    const limitResult = await limitDispatch.execute(
      'call-limit',
      { instruction: 'Do one more hop', targetAgentId: 'worker-b' },
      undefined,
      undefined,
      {} as any,
    );

    expect(host.dispatchWorkerTask).not.toHaveBeenCalled();
    expect(limitResult.details).toMatchObject({
      ok: false,
      error: {
        code: 'CAUSAL_CHAIN_MAX_HOPS_EXCEEDED',
        nextAgentId: 'worker-b',
      },
    });

    // 1st rework: SuperAgent -> worker-a -> SuperAgent -> worker-a MUST be allowed!
    const reworkHop2 = advanceCausalChain(
      advanceCausalChain(
        createRootCausalChain({ rootTriggerId: 'trig-rework', agentId: 'superagent', maxHops: 10 }),
        'worker-a',
      ),
      'superagent',
    );
    const reworkTools = createSuperAgentCustomTools(host, {
      role: 'superagent',
      agentId: 'superagent',
      runId: 'run-sa-rework-1',
      threadId: 'thread-sa-rework',
      workspace: WORKSPACE,
      causalChain: reworkHop2,
    });
    const reworkDispatch = reworkTools.find((tool) => tool.name === SUPERAGENT_DISPATCH_WORKER_TASK_TOOL)!;
    const reworkResult = await reworkDispatch.execute(
      'call-rework-1',
      { instruction: 'Fix review finding #1', targetAgentId: 'worker-a' },
      undefined,
      undefined,
      {} as any,
    );
    expect(host.dispatchWorkerTask).toHaveBeenCalledTimes(1);
    expect(reworkResult.details).toMatchObject({
      ok: true,
      targetAgentId: 'worker-a',
      causalChain: {
        hopCount: 3,
        visitedAgents: ['superagent', 'worker-a', 'superagent', 'worker-a'],
      },
    });

    // Self-trigger is ALWAYS blocked immediately.
    const selfResult = await reworkDispatch.execute(
      'call-self',
      { instruction: 'Dispatch myself', targetAgentId: 'superagent' },
      undefined,
      undefined,
      {} as any,
    );
    expect(host.dispatchWorkerTask).toHaveBeenCalledTimes(1);
    expect(selfResult.details).toMatchObject({
      ok: false,
      error: {
        code: 'CAUSAL_CHAIN_SELF_TRIGGER',
        nextAgentId: 'superagent',
      },
    });

    // Excessive re-entry beyond DEFAULT_CAUSAL_CHAIN_MAX_VISITS_PER_AGENT (3) fails closed even if maxHops=10.
    let exhaustedWorkerVisits = createRootCausalChain({ rootTriggerId: 'trig-reentry', agentId: 'superagent', maxHops: 10 });
    for (let round = 0; round < 3; round += 1) {
      exhaustedWorkerVisits = advanceCausalChain(exhaustedWorkerVisits, 'worker-a');
      exhaustedWorkerVisits = advanceCausalChain(exhaustedWorkerVisits, 'superagent');
    }
    const cappedTools = createSuperAgentCustomTools(host, {
      role: 'superagent',
      agentId: 'superagent',
      runId: 'run-sa-capped',
      threadId: 'thread-sa-capped',
      workspace: WORKSPACE,
      causalChain: exhaustedWorkerVisits,
    });
    const cappedDispatch = cappedTools.find((tool) => tool.name === SUPERAGENT_DISPATCH_WORKER_TASK_TOOL)!;
    const cappedResult = await cappedDispatch.execute(
      'call-capped',
      { instruction: '4th dispatch to worker-a', targetAgentId: 'worker-a' },
      undefined,
      undefined,
      {} as any,
    );
    expect(host.dispatchWorkerTask).toHaveBeenCalledTimes(1);
    expect(cappedResult.details).toMatchObject({
      ok: false,
      error: {
        code: 'CAUSAL_CHAIN_CYCLE_DETECTED',
        nextAgentId: 'worker-a',
      },
    });

    // Scheduler-layer CausalChainError from host is also returned as a structured fail-closed error.
    (host.dispatchWorkerTask as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new CausalChainError('CAUSAL_CHAIN_MAX_HOPS_EXCEEDED', 'Scheduler rejected hop limit', {
        nextAgentId: 'worker-c',
      }),
    );
    const hostRejectResult = await reworkDispatch.execute(
      'call-host-reject',
      { instruction: 'Try new worker', targetAgentId: 'worker-c' },
      undefined,
      undefined,
      {} as any,
    );
    expect(hostRejectResult.details).toMatchObject({
      ok: false,
      error: {
        code: 'CAUSAL_CHAIN_MAX_HOPS_EXCEEDED',
        nextAgentId: 'worker-c',
      },
    });
  });

  it('executes get_task_run_result and submit_review_report cleanly', async () => {
    const host = createMockHost();
    const causalChain = createRootCausalChain({
      rootTriggerId: 'trig-review',
      agentId: 'superagent',
    });
    const tools = createSuperAgentCustomTools(host, {
      role: 'superagent',
      agentId: 'superagent',
      runId: 'run-sa-review',
      threadId: 'thread-sa-review',
      workspace: WORKSPACE,
      causalChain,
    });

    const queryTool = tools.find((tool) => tool.name === SUPERAGENT_GET_TASK_RUN_RESULT_TOOL)!;
    const queryResult = await queryTool.execute(
      'call-q',
      { taskId: 'index.ttl#task_worker_1', includeSteps: true },
      undefined,
      undefined,
      {} as any,
    );
    expect(host.getTaskRunResult).toHaveBeenCalledWith({
      taskId: 'index.ttl#task_worker_1',
      runId: undefined,
      includeSteps: true,
      storeContext: undefined,
    });
    expect(queryResult.details).toMatchObject({
      ok: true,
      taskStatus: 'completed',
      evidences: [expect.objectContaining({ id: 'ev-1' })],
      approvals: [expect.objectContaining({ id: 'appr-1', status: 'approved' })],
    });

    const reportTool = tools.find((tool) => tool.name === SUPERAGENT_SUBMIT_REVIEW_REPORT_TOOL)!;
    const reportResult = await reportTool.execute(
      'call-r',
      {
        taskId: 'index.ttl#task_worker_1',
        runId: 'task/task_worker_1/2026/12/03/runs.ttl#run_worker_1',
        verdict: 'approved',
        summary: 'Verified test evidence and diff against spec.',
        evidenceIds: ['ev-1'],
        findings: ['All 12 unit tests pass'],
        nextAction: 'deliver_to_user',
      },
      undefined,
      undefined,
      {} as any,
    );
    expect(host.submitReviewReport).toHaveBeenCalledWith(expect.objectContaining({
      taskId: 'index.ttl#task_worker_1',
      reviewerAgentId: 'superagent',
      verdict: 'approved',
      reportOutcome: 'accepted',
      evidenceIds: ['ev-1'],
      findings: ['All 12 unit tests pass'],
      nextAction: 'deliver_to_user',
    }));
    expect(reportResult.details).toMatchObject({
      ok: true,
      reportId: 'report-1',
      verdict: 'approved',
      reportOutcome: 'accepted',
    });
  });

  it('never loosens parent budget ceilings when clamping inherited budgets', () => {
    expect(clampInheritedBudget({ maxTokens: 10_000, maxCostUsd: 0.5 }, { maxTokens: 50_000, maxCostUsd: 2 }))
      .toEqual({ maxTokens: 10_000, maxCostUsd: 0.5 });
    expect(clampInheritedBudget({ maxTokens: 10_000 }, { maxTokens: 4_000, maxRuns: 3 }))
      .toEqual({ maxTokens: 4_000, maxRuns: 3 });
  });
});
