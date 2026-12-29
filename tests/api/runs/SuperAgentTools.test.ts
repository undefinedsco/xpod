import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore, type StoreContext } from '../../../src/api/chatkit/store';
import {
  advanceCausalChain,
  CausalChainError,
  createRootCausalChain,
} from '../../../src/api/runs/CausalChain';
import { RunStatus } from '../../../src/api/runs/schema';
import { SuperAgentHost } from '../../../src/api/runs/SuperAgentHost';
import {
  clampInheritedBudget,
  createSuperAgentCustomTools,
  doOwnedPathsOverlap,
  normalizeOwnedPath,
  SUPERAGENT_CANCEL_TASK_RUN_TOOL,
  SUPERAGENT_DISPATCH_WORKER_TASK_TOOL,
  SUPERAGENT_GET_TASK_RUN_RESULT_TOOL,
  SUPERAGENT_LIST_TASKS_TOOL,
  SUPERAGENT_ORCHESTRATION_TOOL_NAMES,
  SUPERAGENT_SUBMIT_REVIEW_REPORT_TOOL,
  type SuperAgentToolHost,
} from '../../../src/api/runs/SuperAgentTools';
import { TaskStatus, TaskTriggerKind } from '../../../src/api/tasks/schema';
import { TaskAuthBindingKind, TaskAuthBindingStatus } from '../../../src/api/tasks/TaskAuthBinding';
import { TaskService } from '../../../src/api/tasks/TaskService';

const WORKSPACE = 'file://localhost/tmp/xpod-superagent-tools';
const OTHER_WORKSPACE = 'file://localhost/tmp/xpod-superagent-other';
const WEB_ID = 'https://id.example/alice/profile/card#me';
const OTHER_WEB_ID = 'https://id.example/bob/profile/card#me';

function createMockHost(): SuperAgentToolHost {
  return {
    dispatchWorkerTask: vi.fn(async (input) => ({
      taskId: 'index.ttl#task_worker_1',
      runId: 'task/task_worker_1/2026/12/03/runs.ttl#run_worker_1',
      threadId: 'task/task_worker_1/index.ttl#thread_1',
      status: 'queued',
      targetAgentId: input.targetAgentId,
      causalChain: input.causalChain,
      ...(input.ownedPaths ? { ownedPaths: input.ownedPaths } : {}),
      ...(input.dependsOnTaskIds ? { dependsOnTaskIds: input.dependsOnTaskIds } : {}),
      ...(input.supersedesTaskId ? { supersedesTaskId: input.supersedesTaskId } : {}),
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
    listTasks: vi.fn(async () => ({
      tasks: [
        {
          taskId: 'index.ttl#task_worker_1',
          title: 'Implement feature',
          status: 'completed',
          agentId: 'worker-coder',
          agentRole: 'worker' as const,
          parentTaskId: 'index.ttl#task_sa_1',
          ownedPaths: ['src/feature.ts'],
          evidenceCount: 1,
          reportCount: 1,
          createdAt: 100,
          updatedAt: 200,
        },
      ],
      total: 1,
    })),
    cancelTaskRun: vi.fn(async (input) => ({
      taskId: input.taskId,
      previousStatus: 'active',
      taskStatus: 'cancelled',
      cancelledRunIds: ['task/task_worker_1/2026/12/03/runs.ttl#run_worker_1'],
      alreadyTerminal: false,
      reason: input.reason,
      superseded: true as const,
      ...(input.supersededByTaskId ? { supersededByTaskId: input.supersededByTaskId } : {}),
    })),
  };
}

function createOwnerContext(webId = WEB_ID): StoreContext {
  return {
    userId: webId,
    auth: {
      type: 'solid',
      webId,
      clientId: 'client-test',
      clientSecret: 'secret-test',
    },
  };
}

function createAuthBinding(webId = WEB_ID) {
  return {
    id: `binding-${webId.includes('bob') ? 'bob' : 'alice'}`,
    kind: TaskAuthBindingKind.SOLID_CLIENT_CREDENTIALS,
    webId,
    clientId: 'client-test',
    status: TaskAuthBindingStatus.ACTIVE,
    createdAt: Math.floor(Date.now() / 1000),
  };
}

describe('SuperAgentTools', () => {
  it('mounts exactly the 5 orchestration tools for superagent and never mounts any tool for worker', () => {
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
      SUPERAGENT_LIST_TASKS_TOOL,
      SUPERAGENT_CANCEL_TASK_RUN_TOOL,
    ]);
    expect(SUPERAGENT_ORCHESTRATION_TOOL_NAMES.size).toBe(5);
    for (const tool of superagentTools) {
      expect(SUPERAGENT_ORCHESTRATION_TOOL_NAMES.has(tool.name)).toBe(true);
    }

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

  it('executes dispatch_worker_task with causalChain propagation, inherited budget ceiling, and strips all 5 orchestration tools from worker', async () => {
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
        allowedTools: [
          'read',
          'edit',
          'dispatch_worker_task',
          'get_task_run_result',
          'submit_review_report',
          'list_tasks',
          'cancel_task_run',
        ],
        ownedPaths: ['src/parser/', 'tests/parser.test.ts'],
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
      ownedPaths: ['src/parser', 'tests/parser.test.ts'],
      allowedTools: ['read', 'edit'],
      disallowedTools: expect.arrayContaining([
        SUPERAGENT_DISPATCH_WORKER_TASK_TOOL,
        SUPERAGENT_GET_TASK_RUN_RESULT_TOOL,
        SUPERAGENT_SUBMIT_REVIEW_REPORT_TOOL,
        SUPERAGENT_LIST_TASKS_TOOL,
        SUPERAGENT_CANCEL_TASK_RUN_TOOL,
      ]),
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
      ownedPaths: ['src/parser', 'tests/parser.test.ts'],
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

  it('executes get_task_run_result, submit_review_report, list_tasks, and cancel_task_run cleanly and blocks self-cancellation', async () => {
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
      taskId: 'index.ttl#task_sa_self',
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
        reviewerRunId: 'task/reviewer/2026/12/03/runs.ttl#run_independent',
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
      reviewerRunId: 'task/reviewer/2026/12/03/runs.ttl#run_independent',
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

    // list_tasks clamps limit > 50 to 50 and passes defaults cleanly.
    const listTool = tools.find((tool) => tool.name === SUPERAGENT_LIST_TASKS_TOOL)!;
    const listResult = await listTool.execute(
      'call-l',
      { parentTaskId: 'index.ttl#task_sa_1', status: 'completed', limit: 200 },
      undefined,
      undefined,
      {} as any,
    );
    expect(host.listTasks).toHaveBeenCalledWith({
      parentTaskId: 'index.ttl#task_sa_1',
      status: 'completed',
      limit: 50,
      storeContext: undefined,
    });
    expect(listResult.details).toMatchObject({
      ok: true,
      total: 1,
      tasks: [expect.objectContaining({ taskId: 'index.ttl#task_worker_1', ownedPaths: ['src/feature.ts'] })],
    });

    // cancel_task_run forbids self-cancellation before touching the host!
    const cancelTool = tools.find((tool) => tool.name === SUPERAGENT_CANCEL_TASK_RUN_TOOL)!;
    const selfCancel = await cancelTool.execute(
      'call-self-cancel',
      { taskId: 'index.ttl#task_sa_self', reason: 'Attempted self cancel' },
      undefined,
      undefined,
      {} as any,
    );
    expect(host.cancelTaskRun).not.toHaveBeenCalled();
    expect(selfCancel.details).toMatchObject({
      ok: false,
      error: { code: 'SELF_CANCELLATION_FORBIDDEN' },
    });

    // Valid cancel_task_run forwards callerRunId/callerTaskId to host.
    const cancelOk = await cancelTool.execute(
      'call-cancel',
      {
        taskId: 'index.ttl#task_worker_1',
        reason: 'Requirement A changed by user',
        supersededByTaskId: 'index.ttl#task_worker_2',
      },
      undefined,
      undefined,
      {} as any,
    );
    expect(host.cancelTaskRun).toHaveBeenCalledWith({
      taskId: 'index.ttl#task_worker_1',
      reason: 'Requirement A changed by user',
      supersededByTaskId: 'index.ttl#task_worker_2',
      callerRunId: 'run-sa-review',
      callerTaskId: 'index.ttl#task_sa_self',
      callerThreadId: 'thread-sa-review',
      storeContext: undefined,
    });
    expect(cancelOk.details).toMatchObject({
      ok: true,
      taskId: 'index.ttl#task_worker_1',
      taskStatus: 'cancelled',
      superseded: true,
      supersededByTaskId: 'index.ttl#task_worker_2',
    });
  });

  it('normalizes ownedPaths and strictly rejects dot segments, backslashes, URIs, absolute paths, percent-encoded traversal, and empty paths', async () => {
    expect(normalizeOwnedPath('src/auth/')).toBe('src/auth');
    expect(normalizeOwnedPath('modules//a.md')).toBe('modules/a.md');
    expect(doOwnedPathsOverlap('src/auth', 'src/auth/login.ts')).toBe(true);
    expect(doOwnedPathsOverlap('src/auth', 'src/auth2/login.ts')).toBe(false);
    expect(doOwnedPathsOverlap('modules/a.md', 'modules/b.md')).toBe(false);

    const host = createMockHost();
    const tools = createSuperAgentCustomTools(host, {
      role: 'superagent',
      agentId: 'superagent',
      runId: 'run-sa-paths',
      threadId: 'thread-sa-paths',
      workspace: WORKSPACE,
      causalChain: createRootCausalChain({ rootTriggerId: 'trig-paths', agentId: 'superagent' }),
    });
    const dispatchTool = tools.find((tool) => tool.name === SUPERAGENT_DISPATCH_WORKER_TASK_TOOL)!;

    const forbiddenPaths = [
      '.',
      './',
      'src/./a.ts',
      '..',
      '../outside.txt',
      'src/../../etc/passwd',
      '/etc/passwd',
      'C:\\repo\\a.ts',
      'src\\auth\\a.ts',
      'file:/etc/passwd',
      'file:///tmp/a',
      'urn:xpod:task:1',
      '%2e%2e/secret',
      'src/%2E%2E/secret',
      '%2e',
      'src%2f..%2fsecret',
      '%252e%252e/secret',
      '',
      '   ',
    ];
    for (const badPath of forbiddenPaths) {
      expect(() => normalizeOwnedPath(badPath)).toThrow(/INVALID_ARGUMENT|ownedPaths/i);
      const res = await dispatchTool.execute(
        'call-bad-path',
        { instruction: 'Touch bad path', ownedPaths: [badPath] },
        undefined,
        undefined,
        {} as any,
      );
      expect(res.details).toMatchObject({
        ok: false,
        error: { code: 'INVALID_ARGUMENT' },
      });
    }
    expect(host.dispatchWorkerTask).not.toHaveBeenCalled();
  });

  it('enforces ownedPaths concurrency conflicts, dependsOnTaskIds readiness, supersedesTaskId auto-cancel, list_tasks, and handleRunFinished suppression through SuperAgentHost', async () => {
    const store = new InMemoryStore<StoreContext>();
    const aliceCtx = createOwnerContext(WEB_ID);
    const bobCtx = createOwnerContext(OTHER_WEB_ID);
    const aliceBinding = createAuthBinding(WEB_ID);

    // Keep background worker runs in-flight until explicitly released so we can test active sibling conflicts & real cancellation.
    const runGates = new Map<string, { aborted: boolean; release: () => void }>();

    const taskService = new TaskService<StoreContext>({
      store,
      executionBackend: {
        async *start(input) {
          let release!: () => void;
          const gate = { aborted: false, release: () => {} };
          const waitPromise = new Promise<void>((resolve) => {
            release = resolve;
            gate.release = resolve;
          });
          const onAbort = () => {
            gate.aborted = true;
            release();
          };
          input.signal?.addEventListener('abort', onAbort, { once: true });
          runGates.set(input.taskId ?? input.runId, gate);
          await waitPromise;
          input.signal?.removeEventListener('abort', onAbort);
          if (input.signal?.aborted) {
            return;
          }
          yield { type: 'text', text: `Completed ${input.prompt.slice(0, 30)}` };
        },
      },
    });

    const host = new SuperAgentHost<StoreContext>({
      store,
      taskService,
      dispatchInBackground: true,
      wakeInBackground: false,
    });

    // Create a parent SuperAgent task + running run so self-cancellation guards can be tested end-to-end.
    const parentTaskId = 'index.ttl#task_sa_parent';
    const parentRunId = 'task/task_sa_parent/2026/12/03/runs.ttl#run_sa_parent';
    const now = Math.floor(Date.now() / 1000);
    await store.saveTask({
      id: parentTaskId,
      title: 'Parent SuperAgent',
      prompt: 'Coordinate project',
      thread: 'task/task_sa_parent/index.ttl#thread_sa',
      workspace: WORKSPACE,
      runner: 'pi:pi',
      status: TaskStatus.ACTIVE,
      triggerKind: TaskTriggerKind.ONCE,
      authBinding: aliceBinding,
      metadata: { agentId: 'superagent', agentRole: 'superagent' },
      createdAt: now,
      updatedAt: now,
    }, aliceCtx);
    await store.saveRun({
      id: parentRunId,
      task: parentTaskId,
      thread: 'task/task_sa_parent/index.ttl#thread_sa',
      workspace: WORKSPACE,
      status: RunStatus.RUNNING,
      runner: 'pi:pi',
      createdAt: now,
      updatedAt: now,
    }, aliceCtx);

    const tools = createSuperAgentCustomTools(host, {
      role: 'superagent',
      agentId: 'superagent',
      runId: parentRunId,
      threadId: 'task/task_sa_parent/index.ttl#thread_sa',
      taskId: parentTaskId,
      workspace: WORKSPACE,
      causalChain: createRootCausalChain({ rootTriggerId: 'trig-host', agentId: 'superagent', maxHops: 10 }),
      storeContext: aliceCtx,
    });

    const dispatchTool = tools.find((t) => t.name === SUPERAGENT_DISPATCH_WORKER_TASK_TOOL)!;
    const listTool = tools.find((t) => t.name === SUPERAGENT_LIST_TASKS_TOOL)!;
    const cancelTool = tools.find((t) => t.name === SUPERAGENT_CANCEL_TASK_RUN_TOOL)!;

    // 1. Dispatch Worker A owning src/auth/
    const dispA = await dispatchTool.execute('d-a', {
      title: 'Module A',
      instruction: 'Implement auth',
      targetAgentId: 'worker-a',
      ownedPaths: ['src/auth/'],
    }, undefined, undefined, {} as any);
    expect(dispA.details).toMatchObject({ ok: true, ownedPaths: ['src/auth'] });
    const taskAId = (dispA.details as any).taskId as string;

    // 2. Dispatch Worker B with DISJOINT ownedPaths (src/auth2/ and modules/b.md) -> ALLOWED!
    const dispB = await dispatchTool.execute('d-b', {
      title: 'Module B',
      instruction: 'Implement billing',
      targetAgentId: 'worker-b',
      ownedPaths: ['src/auth2/', 'modules/b.md'],
    }, undefined, undefined, {} as any);
    expect(dispB.details).toMatchObject({ ok: true, ownedPaths: ['src/auth2', 'modules/b.md'] });
    const taskBId = (dispB.details as any).taskId as string;

    // 3. Dispatch conflicting Worker with overlapping path src/auth/login.ts in same workspace -> BLOCKED!
    const conflictRes = await dispatchTool.execute('d-conflict', {
      title: 'Conflicting auth worker',
      instruction: 'Edit login.ts',
      targetAgentId: 'worker-c',
      ownedPaths: ['src/auth/login.ts'],
    }, undefined, undefined, {} as any);
    expect(conflictRes.details).toMatchObject({
      ok: false,
      error: {
        code: 'WORKSPACE_PATH_CONFLICT',
        conflictingTaskId: taskAId,
        overlappingPaths: ['src/auth/login.ts'],
        hint: 'Cancel/supersede the conflicting task first or assign disjoint ownedPaths.',
      },
    });

    // 4. Same ownedPaths in a DIFFERENT workspace -> ALLOWED!
    const otherWsRes = await dispatchTool.execute('d-other-ws', {
      title: 'Other workspace auth',
      instruction: 'Edit auth in another repo',
      targetAgentId: 'worker-other',
      workspace: OTHER_WORKSPACE,
      ownedPaths: ['src/auth/login.ts'],
    }, undefined, undefined, {} as any);
    expect(otherWsRes.details).toMatchObject({ ok: true });
    runGates.get((otherWsRes.details as any).taskId)?.release();

    // 5. Dispatch Worker D depending on active taskBId -> BLOCKED with pendingDependencies!
    const depBlocked = await dispatchTool.execute('d-dep-blocked', {
      title: 'Integration D',
      instruction: 'Integrate after B',
      targetAgentId: 'worker-d',
      ownedPaths: ['modules/d.md'],
      dependsOnTaskIds: [taskBId],
    }, undefined, undefined, {} as any);
    expect(depBlocked.details).toMatchObject({
      ok: false,
      error: {
        code: 'TASK_DEPENDENCIES_NOT_READY',
        pendingDependencies: [taskBId],
        failedDependencies: [],
      },
    });

    // 5b. Regression (a): supersedesTaskId failing on unready dependency, self-superseded dependency,
    //     or sibling ownedPaths conflict MUST leave the target task ACTIVE (never prematurely cancelled!).
    const supersedeDepFail = await dispatchTool.execute('d-sup-dep-fail', {
      title: 'Supersede A with pending dep B',
      instruction: 'Should fail before cancelling A',
      targetAgentId: 'worker-a-fail-dep',
      ownedPaths: ['src/auth/'],
      supersedesTaskId: taskAId,
      dependsOnTaskIds: [taskBId],
    }, undefined, undefined, {} as any);
    expect(supersedeDepFail.details).toMatchObject({
      ok: false,
      error: {
        code: 'TASK_DEPENDENCIES_NOT_READY',
        pendingDependencies: [taskBId],
        failedDependencies: [],
      },
    });
    expect((await store.loadTask(taskAId, aliceCtx)).status).toBe(TaskStatus.ACTIVE);

    const supersedeSelfDepFail = await dispatchTool.execute('d-sup-self-dep', {
      title: 'Supersede A while depending on A itself',
      instruction: 'Should fail closed as failedDependencies',
      targetAgentId: 'worker-a-self-dep',
      ownedPaths: ['src/auth/'],
      supersedesTaskId: taskAId,
      dependsOnTaskIds: [taskAId],
    }, undefined, undefined, {} as any);
    expect(supersedeSelfDepFail.details).toMatchObject({
      ok: false,
      error: {
        code: 'TASK_DEPENDENCIES_NOT_READY',
        pendingDependencies: [],
        failedDependencies: [taskAId],
      },
    });
    expect((await store.loadTask(taskAId, aliceCtx)).status).toBe(TaskStatus.ACTIVE);

    const supersedeConflictFail = await dispatchTool.execute('d-sup-conflict', {
      title: 'Supersede A while colliding with sibling B',
      instruction: 'Should fail closed before cancelling A',
      targetAgentId: 'worker-a-conflict-b',
      ownedPaths: ['src/auth/', 'modules/b.md'],
      supersedesTaskId: taskAId,
    }, undefined, undefined, {} as any);
    expect(supersedeConflictFail.details).toMatchObject({
      ok: false,
      error: {
        code: 'WORKSPACE_PATH_CONFLICT',
        conflictingTaskId: taskBId,
        overlappingPaths: ['modules/b.md'],
      },
    });
    expect((await store.loadTask(taskAId, aliceCtx)).status).toBe(TaskStatus.ACTIVE);

    // 6. Dispatch replacement Worker A-v2 with supersedesTaskId: taskAId & SAME ownedPaths -> ALLOWED!
    //    Host auto-cancels taskAId and links supersededByTaskId -> taskA2Id!
    const dispA2 = await dispatchTool.execute('d-a2', {
      title: 'Module A v2',
      instruction: 'Implement updated auth v2',
      targetAgentId: 'worker-a2',
      ownedPaths: ['src/auth/'],
      supersedesTaskId: taskAId,
    }, undefined, undefined, {} as any);
    expect(dispA2.details).toMatchObject({
      ok: true,
      ownedPaths: ['src/auth'],
      supersedesTaskId: taskAId,
    });
    const taskA2Id = (dispA2.details as any).taskId as string;

    const loadedA1 = await store.loadTask(taskAId, aliceCtx);
    expect(loadedA1.status).toBe(TaskStatus.CANCELLED);
    expect(loadedA1.metadata).toMatchObject({
      superseded: true,
      supersededByTaskId: taskA2Id,
    });

    // 7. handleRunFinished for superseded/cancelled A-v1 MUST NOT create Evidence or wake SuperAgent!
    const suppressedOutcome = await host.handleRunFinished({
      runId: (dispA.details as any).runId,
      taskId: taskAId,
      parentTaskId,
      threadId: (dispA.details as any).threadId,
      status: 'cancelled',
      agentId: 'worker-a',
      notifyAgentId: 'superagent',
      workspace: WORKSPACE,
      finishedAt: Math.floor(Date.now() / 1000),
    }, aliceCtx);
    expect(suppressedOutcome).toEqual({
      evidenceIds: [],
      woken: false,
      blocked: true,
      errorCode: 'SUPERSEDED_OR_CANCELLED_TASK',
    });
    expect(await store.listEvidence(aliceCtx, { taskId: taskAId })).toHaveLength(0);

    // 8. Dependency on cancelled/superseded taskAId -> BLOCKED with failedDependencies!
    const depFailed = await dispatchTool.execute('d-dep-failed', {
      title: 'Depends on cancelled A1',
      instruction: 'Should fail closed',
      targetAgentId: 'worker-e',
      dependsOnTaskIds: [taskAId],
    }, undefined, undefined, {} as any);
    expect(depFailed.details).toMatchObject({
      ok: false,
      error: {
        code: 'TASK_DEPENDENCIES_NOT_READY',
        pendingDependencies: [],
        failedDependencies: [taskAId],
      },
    });

    // 9. Complete taskBId, then dispatch Worker D depending on taskBId -> ALLOWED!
    runGates.get(taskBId)?.release();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect((await store.loadTask(taskBId, aliceCtx)).status).toBe(TaskStatus.COMPLETED);

    const depReady = await dispatchTool.execute('d-dep-ready', {
      title: 'Integration D',
      instruction: 'Integrate after B completed',
      targetAgentId: 'worker-d',
      ownedPaths: ['modules/d.md'],
      dependsOnTaskIds: [taskBId],
    }, undefined, undefined, {} as any);
    expect(depReady.details).toMatchObject({
      ok: true,
      dependsOnTaskIds: [taskBId],
    });
    const taskDId = (depReady.details as any).taskId as string;

    // 10. Host-level self-cancellation guard via callerRunId (even when callerTaskId omitted)
    await expect(host.cancelTaskRun({
      taskId: parentTaskId,
      reason: 'Try self-cancel by runId',
      callerRunId: parentRunId,
      storeContext: aliceCtx,
    })).rejects.toMatchObject({ code: 'SELF_CANCELLATION_FORBIDDEN' });

    // 11. Idempotent cancel_task_run on already-cancelled taskAId returns cleanly without throwing!
    const idempotentCancel = await cancelTool.execute('c-idempotent', {
      taskId: taskAId,
      reason: 'Duplicate cancel call',
    }, undefined, undefined, {} as any);
    expect(idempotentCancel.details).toMatchObject({
      ok: true,
      taskId: taskAId,
      previousStatus: 'cancelled',
      taskStatus: 'cancelled',
      alreadyTerminal: true,
      superseded: true,
      supersededByTaskId: taskA2Id,
    });

    // 11b. Regression (c): cancel_task_run on an already COMPLETED task (including non-canonical task ref)
    //      preserves status='completed', sets superseded=true, alreadyTerminal=true, and records supersededByTaskId!
    const cancelCompleted = await cancelTool.execute('c-completed', {
      taskId: `task/${taskBId}`,
      reason: 'Post-completion requirement revision',
      supersededByTaskId: 'index.ttl#task_b_v2',
    }, undefined, undefined, {} as any);
    expect(cancelCompleted.details).toMatchObject({
      ok: true,
      taskId: taskBId,
      previousStatus: TaskStatus.COMPLETED,
      taskStatus: TaskStatus.COMPLETED,
      alreadyTerminal: true,
      superseded: true,
      supersededByTaskId: 'index.ttl#task_b_v2',
    });
    const reloadedB = await store.loadTask(taskBId, aliceCtx);
    expect(reloadedB.status).toBe(TaskStatus.COMPLETED);
    expect(reloadedB.metadata).toMatchObject({
      superseded: true,
      supersededByTaskId: 'index.ttl#task_b_v2',
      cancelledReason: 'Post-completion requirement revision',
    });

    // 12. Owner scope isolation + Regression (b):
    //     Bob cannot see or cancel Alice's tasks, AND even if a shared store returns another owner's
    //     active sibling task in the same workspace with the same ownedPaths, it MUST NOT conflict
    //     or leak conflictingTaskId across tenants!
    const bobList = await host.listTasks({ storeContext: bobCtx });
    expect(bobList.tasks).toEqual([]);
    await expect(host.cancelTaskRun({
      taskId: taskA2Id,
      reason: 'Cross-tenant cancel attempt',
      storeContext: bobCtx,
    })).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });

    await store.saveTask({
      id: 'index.ttl#task_foreign_owner_active',
      title: 'Foreign owner active task on src/auth',
      prompt: 'Bob active task',
      thread: 'task/task_foreign_owner_active/index.ttl#thread_bob',
      workspace: WORKSPACE,
      runner: 'pi:pi',
      status: TaskStatus.ACTIVE,
      triggerKind: TaskTriggerKind.ONCE,
      authBinding: createAuthBinding(OTHER_WEB_ID),
      metadata: {
        agentId: 'worker-bob',
        agentRole: 'worker',
        ownedPaths: ['src/shared-tenant/'],
      },
      createdAt: now,
      updatedAt: now,
    }, aliceCtx);

    const crossTenantDispatch = await dispatchTool.execute('d-cross-tenant', {
      title: 'Alice worker on src/shared-tenant/',
      instruction: 'Must ignore foreign-owner active task on same workspace & path',
      targetAgentId: 'worker-alice-tenant',
      ownedPaths: ['src/shared-tenant/index.ts'],
    }, undefined, undefined, {} as any);
    expect(crossTenantDispatch.details).toMatchObject({
      ok: true,
      ownedPaths: ['src/shared-tenant/index.ts'],
    });

    // 13. list_tasks returns accurate progress ledger with supersession links & status filters!
    const listAll = await listTool.execute('l-all', { parentTaskId }, undefined, undefined, {} as any);
    const items = (listAll.details as any).tasks as Array<Record<string, any>>;
    const itemA1 = items.find((t) => t.taskId === taskAId);
    const itemA2 = items.find((t) => t.taskId === taskA2Id);
    const itemB = items.find((t) => t.taskId === taskBId);
    const itemD = items.find((t) => t.taskId === taskDId);
    expect(itemA1).toMatchObject({
      status: 'cancelled',
      ownedPaths: ['src/auth'],
      supersededByTaskId: taskA2Id,
    });
    expect(itemA2).toMatchObject({
      ownedPaths: ['src/auth'],
      supersedesTaskId: taskAId,
    });
    expect(itemB).toMatchObject({
      status: 'completed',
      ownedPaths: ['src/auth2', 'modules/b.md'],
    });
    expect(itemD).toMatchObject({
      dependsOnTaskIds: [taskBId],
      ownedPaths: ['modules/d.md'],
    });

    const listCancelled = await listTool.execute('l-cancelled', {
      parentTaskId,
      status: 'cancelled',
    }, undefined, undefined, {} as any);
    expect((listCancelled.details as any).tasks.map((t: any) => t.taskId)).toEqual([taskAId]);

    // Release remaining gates cleanly so no dangling timers remain.
    for (const gate of runGates.values()) {
      gate.release();
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  });

  it('never loosens parent budget ceilings when clamping inherited budgets', () => {
    expect(clampInheritedBudget({ maxTokens: 10_000, maxCostUsd: 0.5 }, { maxTokens: 50_000, maxCostUsd: 2 }))
      .toEqual({ maxTokens: 10_000, maxCostUsd: 0.5 });
    expect(clampInheritedBudget({ maxTokens: 10_000 }, { maxTokens: 4_000, maxRuns: 3 }))
      .toEqual({ maxTokens: 4_000, maxRuns: 3 });
  });
});
