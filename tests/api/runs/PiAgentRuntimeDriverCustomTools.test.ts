import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai/compat';
import * as pi from '@earendil-works/pi-coding-agent';
import { PiAgentRuntimeDriver, type PiAgentRuntimeDriverOptions } from '../../../src/api/runs/PiAgentRuntimeDriver';
import type { AgentRuntimeEvent } from '../../../src/api/runs/AgentRuntimeTypes';
import type { RunExecutionInput } from '../../../src/api/runs/RunExecutionBackend';
import { createRootCausalChain } from '../../../src/api/runs/CausalChain';
import {
  createSuperAgentCustomToolsResolver,
  SUPERAGENT_CANCEL_TASK_RUN_TOOL,
  SUPERAGENT_DISPATCH_WORKER_TASK_TOOL,
  SUPERAGENT_GET_TASK_RUN_RESULT_TOOL,
  SUPERAGENT_LIST_TASKS_TOOL,
  SUPERAGENT_SUBMIT_REVIEW_REPORT_TOOL,
  type SuperAgentToolHost,
} from '../../../src/api/runs/SuperAgentTools';
import { ASSISTANT_AGENT_ID, ASSISTANT_TOOL_NAMES, createPodAssistantTools } from '../../../src/api/runs/PodAssistant';
import type { SolidFS } from '../../../src/solidfs';

function assistantStream(content: AssistantMessage['content']): StreamFn {
  return (model) => {
    const message: AssistantMessage = {
      role: 'assistant',
      content,
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: content.some((part) => part.type === 'toolCall') ? 'toolUse' : 'stop',
      timestamp: Date.now(),
    };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'start', partial: message });
    stream.push({ type: 'done', reason: message.stopReason as 'stop' | 'toolUse', message });
    return stream;
  };
}

async function createDriverFixture(
  streamFn: StreamFn,
  driverOptions: PiAgentRuntimeDriverOptions = {},
) {
  const root = path.join(process.cwd(), '.test-data', 'pi-superagent-custom-tools');
  fs.mkdirSync(root, { recursive: true });
  const workdir = fs.mkdtempSync(path.join(root, 'session-'));
  const workspace = pathToFileURL(workdir).href;
  const manifest = { workspace, cwd: workdir, projection: 'copy' as const, entries: [] };
  const commit = vi.fn(async () => manifest);
  const rollback = vi.fn(async () => undefined);
  const solidfs: SolidFS = { prepare: async () => ({ cwd: workdir, manifest, commit, rollback }) };

  const capturedSessionOptions: Array<NonNullable<Parameters<typeof pi.createAgentSession>[0]>> = [];
  const sessions: pi.AgentSession[] = [];

  class IsolatedResourceLoader extends pi.DefaultResourceLoader {
    public constructor(options: NonNullable<ConstructorParameters<typeof pi.DefaultResourceLoader>[0]>) {
      super({ ...options, agentDir: workdir, agentsFilesOverride: () => ({ agentsFiles: [] }) });
    }
  }

  const sdk: typeof pi = {
    ...pi,
    DefaultResourceLoader: IsolatedResourceLoader,
    createAgentSession: async (options) => {
      if (options) {
        capturedSessionOptions.push(options);
      }
      const result = await pi.createAgentSession({
        ...options,
        settingsManager: pi.SettingsManager.inMemory({
          retry: { enabled: false },
          compaction: { enabled: false },
        }),
      });
      sessions.push(result.session);
      result.session.agent.streamFunction = (model, context, streamOptions) =>
        streamFn(model, context, { ...streamOptions, apiKey: streamOptions?.apiKey ?? 'fixture-key' });
      return result;
    },
  };

  const driver = new PiAgentRuntimeDriver({
    ...driverOptions,
    piSdk: sdk,
    solidfs,
    solidfsProjection: 'copy',
  });

  const makeInput = (overrides: Partial<RunExecutionInput> = {}): RunExecutionInput => ({
    runId: 'run_superagent_test',
    threadId: 'thread_superagent_test',
    prompt: 'Coordinate the worker task',
    conversation: [],
    config: {
      workspace,
      runner: { type: 'pi', protocol: 'pi' },
      aiConnection: {
        baseUrl: 'https://gateway.invalid/v1',
        apiKey: 'fixture-key',
        model: 'fixture-model',
      },
      ...overrides.config,
    },
    ...overrides,
  });

  return {
    driver,
    workspace,
    workdir,
    commit,
    rollback,
    capturedSessionOptions,
    sessions,
    makeInput,
    cleanup: async () => {
      for (const session of sessions) {
        await session.abort().catch(() => undefined);
        session.dispose();
      }
      fs.rmSync(workdir, { recursive: true, force: true });
    },
  };
}

async function drainEvents(driver: PiAgentRuntimeDriver, input: RunExecutionInput): Promise<AgentRuntimeEvent[]> {
  const events: AgentRuntimeEvent[] = [];
  for await (const event of driver.start(input)) {
    events.push(event);
  }
  return events;
}

describe('PiAgentRuntimeDriver role-scoped customTools & SuperAgent plan-mode lock', () => {
  afterAll(() => {
    fs.rmSync(path.join(process.cwd(), '.test-data', 'pi-superagent-custom-tools'), { recursive: true, force: true });
  });
  it('injects SuperAgent customTools alongside request_approval, executes dispatch_worker_task in Pi session, and strips write/edit/bash', async () => {
    const host: SuperAgentToolHost = {
      dispatchWorkerTask: vi.fn(async (input) => ({
        taskId: 'index.ttl#task_child_1',
        runId: 'task/task_child_1/2026/12/03/runs.ttl#run_child_1',
        status: 'queued',
        targetAgentId: input.targetAgentId,
        causalChain: input.causalChain,
      })),
      getTaskRunResult: vi.fn(async () => ({
        taskId: 'index.ttl#task_child_1',
        taskStatus: 'completed',
        evidences: [],
        approvals: [],
      })),
      submitReviewReport: vi.fn(async (input) => ({
        reportId: 'report-1',
        taskId: input.taskId,
        verdict: input.verdict,
        reportOutcome: input.reportOutcome,
        summary: input.summary,
        evidenceIds: input.evidenceIds,
        findings: input.findings,
      })),
      listTasks: vi.fn(async () => ({ tasks: [], total: 0 })),
      cancelTaskRun: vi.fn(async (input) => ({
        taskId: input.taskId,
        previousStatus: 'active',
        taskStatus: 'cancelled',
        cancelledRunIds: [],
        alreadyTerminal: false,
        reason: input.reason,
        superseded: true as const,
        supersededByTaskId: input.supersededByTaskId,
      })),
    };

    let turn = 0;
    const streamFn: StreamFn = (model, context, options) => {
      turn += 1;
      if (turn === 1) {
        return assistantStream([
          {
            type: 'toolCall',
            id: 'tc-dispatch-1',
            name: SUPERAGENT_DISPATCH_WORKER_TASK_TOOL,
            arguments: {
              title: 'Run targeted refactor',
              instruction: 'Refactor module A',
              targetAgentId: 'worker-refactor',
            },
          },
        ])(model, context, options);
      }
      return assistantStream([
        { type: 'text', text: 'Dispatched worker-refactor cleanly.' },
      ])(model, context, options);
    };

    const app = await createDriverFixture(streamFn, {
      resolveCustomTools: createSuperAgentCustomToolsResolver(host),
    });
    try {
      const input = app.makeInput({
        causalChain: createRootCausalChain({ rootTriggerId: 'trig-sa', agentId: 'superagent' }),
        config: {
          workspace: app.workspace,
          runner: { type: 'pi', protocol: 'pi' },
          agentRole: 'superagent',
          // Even if caller misconfigures permissionMode or allowedTools with write/edit/bash,
          // SuperAgent MUST stay strictly read-only (plan).
          agentConfig: {
            id: 'superagent',
            displayName: 'SuperAgent',
            systemPrompt: 'You are SuperAgent.',
            executorType: 'claude',
            permissionMode: 'default',
            allowedTools: ['read', 'write', 'edit', 'bash'],
            mcpServers: {},
            skills: [],
            enabled: true,
          },
          aiConnection: {
            baseUrl: 'https://gateway.invalid/v1',
            apiKey: 'fixture-key',
            model: 'fixture-model',
          },
        },
      });

      const events = await drainEvents(app.driver, input);
      expect(events).toEqual([{ type: 'text', text: 'Dispatched worker-refactor cleanly.' }]);
      expect(host.dispatchWorkerTask).toHaveBeenCalledTimes(1);

      expect(app.capturedSessionOptions).toHaveLength(1);
      const baseToolNames = app.capturedSessionOptions[0].tools ?? [];
      expect(baseToolNames).toContain('read');
      expect(baseToolNames).not.toContain('write');
      expect(baseToolNames).not.toContain('edit');
      expect(baseToolNames).not.toContain('bash');

      const customToolNames = (app.capturedSessionOptions[0].customTools ?? []).map((tool) => tool.name);
      expect(customToolNames).toEqual(expect.arrayContaining([
        'read',
        'request_approval',
        SUPERAGENT_DISPATCH_WORKER_TASK_TOOL,
        SUPERAGENT_GET_TASK_RUN_RESULT_TOOL,
        SUPERAGENT_SUBMIT_REVIEW_REPORT_TOOL,
        SUPERAGENT_LIST_TASKS_TOOL,
        SUPERAGENT_CANCEL_TASK_RUN_TOOL,
      ]));
      expect(customToolNames).not.toContain('write');
      expect(customToolNames).not.toContain('edit');
      expect(customToolNames).not.toContain('bash');
      // SuperAgent read-only plan run must NEVER commit stale snapshots over Worker writes.
      expect(app.commit).not.toHaveBeenCalled();
      expect(app.rollback).toHaveBeenCalledTimes(1);
    } finally {
      await app.cleanup();
    }
  });

  it('never mounts any SuperAgent orchestration tool for worker runs and keeps warm runtimes isolated by role', async () => {
    const app = await createDriverFixture(assistantStream([{ type: 'text', text: 'ok' }]), {
      // Even if a buggy resolver tries to return SuperAgent orchestration tools for a worker, driver strips all of them.
      resolveCustomTools: () => [
        {
          name: SUPERAGENT_DISPATCH_WORKER_TASK_TOOL,
          label: 'Illegal worker dispatch',
          description: 'Should be stripped for worker',
          parameters: { type: 'object', properties: {} } as any,
          execute: async () => ({ content: [{ type: 'text', text: 'nope' }], details: {} }),
        },
        {
          name: SUPERAGENT_GET_TASK_RUN_RESULT_TOOL,
          label: 'Illegal worker query',
          description: 'Should be stripped for worker',
          parameters: { type: 'object', properties: {} } as any,
          execute: async () => ({ content: [{ type: 'text', text: 'nope' }], details: {} }),
        },
        {
          name: SUPERAGENT_SUBMIT_REVIEW_REPORT_TOOL,
          label: 'Illegal worker review',
          description: 'Should be stripped for worker',
          parameters: { type: 'object', properties: {} } as any,
          execute: async () => ({ content: [{ type: 'text', text: 'nope' }], details: {} }),
        },
        {
          name: SUPERAGENT_LIST_TASKS_TOOL,
          label: 'Illegal worker list_tasks',
          description: 'Should be stripped for worker',
          parameters: { type: 'object', properties: {} } as any,
          execute: async () => ({ content: [{ type: 'text', text: 'nope' }], details: {} }),
        },
        {
          name: SUPERAGENT_CANCEL_TASK_RUN_TOOL,
          label: 'Illegal worker cancel_task_run',
          description: 'Should be stripped for worker',
          parameters: { type: 'object', properties: {} } as any,
          execute: async () => ({ content: [{ type: 'text', text: 'nope' }], details: {} }),
        },
        {
          name: 'custom_diag',
          label: 'Diag',
          description: 'Harmless diagnostic tool',
          parameters: { type: 'object', properties: {} } as any,
          execute: async () => ({ content: [{ type: 'text', text: 'ok' }], details: {} }),
        },
      ],
    });
    try {
      // 1. Run as worker first (populates warm runtime with coding tools).
      const workerEvents = await drainEvents(app.driver, app.makeInput({
        runId: 'run_worker_first',
        config: {
          workspace: app.workspace,
          runner: { type: 'pi', protocol: 'pi' },
          agentRole: 'worker',
          aiConnection: {
            baseUrl: 'https://gateway.invalid/v1',
            apiKey: 'fixture-key',
            model: 'fixture-model',
          },
        },
      }));
      expect(workerEvents).toEqual([{ type: 'text', text: 'ok' }]);
      const workerBaseTools = app.capturedSessionOptions[0].tools ?? [];
      expect(workerBaseTools).toEqual(expect.arrayContaining(['read', 'write', 'edit', 'bash']));
      const workerCustomTools = (app.capturedSessionOptions[0].customTools ?? []).map((t) => t.name);
      expect(workerCustomTools).toEqual(expect.arrayContaining(['request_approval', 'custom_diag']));
      expect(workerCustomTools).not.toContain(SUPERAGENT_DISPATCH_WORKER_TASK_TOOL);

      // 2. Run as superagent on the SAME workdir — must NOT reuse worker's warm coding tools!
      const saEvents = await drainEvents(app.driver, app.makeInput({
        runId: 'run_sa_second',
        config: {
          workspace: app.workspace,
          runner: { type: 'pi', protocol: 'pi' },
          agentRole: 'superagent',
          aiConnection: {
            baseUrl: 'https://gateway.invalid/v1',
            apiKey: 'fixture-key',
            model: 'fixture-model',
          },
        },
      }));
      expect(saEvents).toEqual([{ type: 'text', text: 'ok' }]);
      const saBaseTools = app.capturedSessionOptions[1].tools ?? [];
      expect(saBaseTools).not.toContain('write');
      expect(saBaseTools).not.toContain('edit');
      expect(saBaseTools).not.toContain('bash');
    } finally {
      await app.cleanup();
    }
  });

  it('enforces sandboxed-process execution boundary: workers stay sandboxed, SuperAgent plan-mode runs host tools in-process, writable host tools fail closed', async () => {
    const sandboxedRunner = vi.fn(async function* () {
      yield { type: 'text' as const, text: 'from-sandbox' };
    });
    const host: SuperAgentToolHost = {
      dispatchWorkerTask: vi.fn(async (input) => ({
        taskId: 'index.ttl#task_child_sb',
        status: 'queued',
        targetAgentId: input.targetAgentId,
        causalChain: input.causalChain,
      })),
      getTaskRunResult: vi.fn(async () => ({ taskId: 't', taskStatus: 'completed', evidences: [], approvals: [] })),
      submitReviewReport: vi.fn(async (input) => ({
        reportId: 'r',
        taskId: input.taskId,
        verdict: input.verdict,
        reportOutcome: input.reportOutcome,
        summary: input.summary,
        evidenceIds: [],
        findings: [],
      })),
      listTasks: vi.fn(async () => ({ tasks: [], total: 0 })),
      cancelTaskRun: vi.fn(async (input) => ({
        taskId: input.taskId,
        previousStatus: 'active',
        taskStatus: 'cancelled',
        cancelledRunIds: [],
        alreadyTerminal: false,
        reason: input.reason,
        superseded: true as const,
      })),
    };

    const app = await createDriverFixture(assistantStream([{ type: 'text', text: 'from-host-plan' }]), {
      agentLoopIsolation: 'sandboxed-process',
      sandboxedLoopRunner: sandboxedRunner,
      resolveCustomTools: createSuperAgentCustomToolsResolver(host),
    });

    try {
      // 1. Worker resolves [] customTools -> stays in sandboxedLoopRunner and commits its writes!
      const workerEvents = await drainEvents(app.driver, app.makeInput({
        runId: 'run_sb_worker',
        config: {
          workspace: app.workspace,
          runner: { type: 'pi', protocol: 'pi' },
          agentRole: 'worker',
          aiConnection: {
            baseUrl: 'https://gateway.invalid/v1',
            apiKey: 'fixture-key',
            model: 'fixture-model',
          },
        },
      }));
      expect(workerEvents).toEqual([{ type: 'text', text: 'from-sandbox' }]);
      expect(sandboxedRunner).toHaveBeenCalledTimes(1);
      expect(app.commit).toHaveBeenCalledTimes(1);

      // 2. SuperAgent resolves host orchestration tools & is hard-locked to plan -> executes in-process with read-only base tools and NEVER commits!
      app.commit.mockClear();
      app.rollback.mockClear();
      const saEvents = await drainEvents(app.driver, app.makeInput({
        runId: 'run_sb_superagent',
        config: {
          workspace: app.workspace,
          runner: { type: 'pi', protocol: 'pi' },
          agentRole: 'superagent',
          aiConnection: {
            baseUrl: 'https://gateway.invalid/v1',
            apiKey: 'fixture-key',
            model: 'fixture-model',
          },
        },
      }));
      expect(saEvents).toEqual([{ type: 'text', text: 'from-host-plan' }]);
      expect(sandboxedRunner).toHaveBeenCalledTimes(1);
      expect(app.commit).not.toHaveBeenCalled();
      expect(app.rollback).toHaveBeenCalledTimes(1);
      const saBaseTools = app.capturedSessionOptions[0].tools ?? [];
      expect(saBaseTools).not.toContain('write');
      expect(saBaseTools).not.toContain('edit');
      expect(saBaseTools).not.toContain('bash');

      // 2b. Sandboxed plan-mode run with no customTools also NEVER commits!
      app.commit.mockClear();
      app.rollback.mockClear();
      const planWorkerEvents = await drainEvents(app.driver, app.makeInput({
        runId: 'run_sb_plan_only',
        resolveCustomTools: () => [],
        config: {
          workspace: app.workspace,
          runner: { type: 'pi', protocol: 'pi' },
          agentRole: 'worker',
          agentConfig: {
            id: 'readonly-verifier',
            displayName: 'Verifier',
            systemPrompt: 'Read-only.',
            executorType: 'claude',
            permissionMode: 'plan',
            mcpServers: {},
            skills: [],
            enabled: true,
          },
          aiConnection: {
            baseUrl: 'https://gateway.invalid/v1',
            apiKey: 'fixture-key',
            model: 'fixture-model',
          },
        },
      }));
      expect(planWorkerEvents).toEqual([{ type: 'text', text: 'from-sandbox' }]);
      expect(app.commit).not.toHaveBeenCalled();
      expect(app.rollback).toHaveBeenCalledTimes(1);

      // 3. Non-plan worker attempting to attach host-bound customTools under sandboxed-process -> FAIL CLOSED!
      const illegalEvents = await drainEvents(app.driver, app.makeInput({
        runId: 'run_sb_illegal_worker',
        resolveCustomTools: () => [
          {
            name: 'host_tool',
            label: 'Host tool',
            description: 'Host callback',
            parameters: { type: 'object', properties: {} } as any,
            execute: async () => ({ content: [{ type: 'text', text: 'bad' }], details: {} }),
          },
        ],
        config: {
          workspace: app.workspace,
          runner: { type: 'pi', protocol: 'pi' },
          agentRole: 'worker',
          aiConnection: {
            baseUrl: 'https://gateway.invalid/v1',
            apiKey: 'fixture-key',
            model: 'fixture-model',
          },
        },
      }));
      expect(illegalEvents).toEqual([
        {
          type: 'error',
          message: expect.stringContaining('permissionMode="plan"'),
        },
      ]);
    } finally {
      await app.cleanup();
    }
  });

  it('keeps SuperAgent inside sandboxed-process with 0 orchestration customTools and enables bash (without write/edit) only when sandboxedReadOnlyBash is true', async () => {
    const sandboxedRunner = vi.fn(async function* () {
      yield { type: 'text' as const, text: 'from-ro-sandbox' };
    });

    const app = await createDriverFixture(assistantStream([{ type: 'text', text: 'ok' }]), {
      agentLoopIsolation: 'sandboxed-process',
      sandboxedLoopRunner: sandboxedRunner,
    });

    try {
      const saEvents = await drainEvents(app.driver, app.makeInput({
        runId: 'run_sb_sa_zero_custom',
        config: {
          workspace: app.workspace,
          runner: { type: 'pi', protocol: 'pi' },
          agentRole: 'superagent',
          aiConnection: {
            baseUrl: 'http://127.0.0.1:3000/v1',
            apiKey: 'xpod_inv_v1.test.token',
            model: 'kimi-k3',
          },
        },
      }));
      expect(saEvents).toEqual([{ type: 'text', text: 'from-ro-sandbox' }]);
      expect(sandboxedRunner).toHaveBeenCalledTimes(1);
      expect(app.commit).not.toHaveBeenCalled();
      expect(app.rollback).toHaveBeenCalledTimes(1);

      // Verify workerEnv injects XPOD_GATEWAY_URL + XPOD_INVOCATION_TOKEN + authoritative XPOD_POD_URL ONLY for superagent (and never for worker or sk-).
      const saEnv = (app.driver as any).workerEnv(app.makeInput({
        context: { podUrl: 'http://127.0.0.1:3000/alice/' },
        config: {
          workspace: app.workspace,
          runner: { type: 'pi', protocol: 'pi' },
          agentRole: 'superagent',
          aiConnection: {
            baseUrl: 'http://127.0.0.1:3000/v1',
            apiKey: 'xpod_inv_v1.test.token',
          },
        },
      }), 'superagent') as Record<string, string>;
      expect(saEnv.XPOD_GATEWAY_URL).toBe('http://127.0.0.1:3000');
      expect(saEnv.XPOD_INVOCATION_TOKEN).toBe('xpod_inv_v1.test.token');
      expect(saEnv.XPOD_POD_URL).toBe('http://127.0.0.1:3000/alice/');

      const workerEnv = (app.driver as any).workerEnv(app.makeInput({
        context: { podUrl: 'http://127.0.0.1:3000/alice/' },
        config: {
          workspace: app.workspace,
          runner: { type: 'pi', protocol: 'pi' },
          agentRole: 'worker',
          aiConnection: {
            baseUrl: 'http://127.0.0.1:3000/v1',
            apiKey: 'xpod_inv_v1.worker.token',
          },
        },
      }), 'worker') as Record<string, string>;
      expect(workerEnv.XPOD_GATEWAY_URL).toBeUndefined();
      expect(workerEnv.XPOD_INVOCATION_TOKEN).toBeUndefined();
      expect(workerEnv.XPOD_POD_URL).toBeUndefined();

      const skEnv = (app.driver as any).workerEnv(app.makeInput({
        config: {
          workspace: app.workspace,
          runner: { type: 'pi', protocol: 'pi' },
          agentRole: 'superagent',
          aiConnection: {
            baseUrl: 'http://127.0.0.1:3000/v1',
            apiKey: 'sk-never-inject',
          },
        },
      }), 'superagent') as Record<string, string>;
      expect(skEnv.XPOD_INVOCATION_TOKEN).toBeUndefined();

      // Verify sandboxedReadOnlyBash allows bash alongside read/grep/find/ls for SuperAgent while strictly stripping write/edit,
      // and keeps non-superagent plan mode strictly without bash!
      const sandboxedWorkerDriver = new PiAgentRuntimeDriver({
        sandboxedReadOnlyBash: true,
      });
      const fakeWorkspace = {
        cwd: app.workdir,
        manifest: { workspace: app.workspace, cwd: app.workdir, projection: 'direct' as const, entries: [] },
        commit: vi.fn(),
        rollback: vi.fn(),
      };
      const saTools = ((sandboxedWorkerDriver as any).resolveTools(pi, fakeWorkspace, {
        workspace: app.workspace,
        runner: { type: 'pi', protocol: 'pi' },
        agentRole: 'superagent',
        agentConfig: {
          id: 'superagent',
          displayName: 'SuperAgent',
          systemPrompt: '',
          executorType: 'pi',
          permissionMode: 'default',
          allowedTools: ['read', 'grep', 'find', 'ls', 'bash', 'write', 'edit'],
          mcpServers: {},
          skills: [],
          enabled: true,
        },
      }) as Array<{ name: string }>).map((t) => t.name);
      expect(saTools).toEqual(['read', 'grep', 'find', 'ls', 'bash']);

      const normalPlanTools = ((sandboxedWorkerDriver as any).resolveTools(pi, fakeWorkspace, {
        workspace: app.workspace,
        runner: { type: 'pi', protocol: 'pi' },
        agentRole: 'worker',
        agentConfig: {
          id: 'readonly-worker',
          displayName: 'Readonly Worker',
          systemPrompt: '',
          executorType: 'pi',
          permissionMode: 'plan',
          mcpServers: {},
          skills: [],
          enabled: true,
        },
      }) as Array<{ name: string }>).map((t) => t.name);
      expect(normalPlanTools).toEqual(['read', 'grep', 'find', 'ls']);
    } finally {
      await app.cleanup();
    }
  });

  it('runs the Pod assistant without an OS sandbox and without any tool that reaches the host', async () => {
    const fixture = await createDriverFixture(assistantStream([ { type: 'text', text: '好' } ]), {
      agentLoopIsolation: 'sandboxed-process', requireSandbox: true, sandboxSuperAgent: true,
      resolveCustomTools: async () => createPodAssistantTools({ podUrl: 'https://pod.example/alice/', fetch: globalThis.fetch }),
    });
    try {
      const events = await drainEvents(fixture.driver, fixture.makeInput({ config: {
        workspace: fixture.workspace, runner: { type: 'pi', protocol: 'pi' },
        agentConfig: { id: ASSISTANT_AGENT_ID, permissionMode: 'plan', allowedTools: [ ...ASSISTANT_TOOL_NAMES ], systemPrompt: '' } as never,
        aiConnection: { baseUrl: 'https://gateway.invalid/v1', apiKey: 'fixture-key', model: 'fixture-model' },
      } }));
      expect(events.filter(event => event.type === 'error')).toEqual([]);
      expect(fixture.sessions[0].getActiveToolNames().sort()).toEqual([ ...ASSISTANT_TOOL_NAMES, 'request_approval' ].sort());
      expect(fixture.commit).not.toHaveBeenCalled();
    } finally {
      await fixture.cleanup();
    }
  });
});
