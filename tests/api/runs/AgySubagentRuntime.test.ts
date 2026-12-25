import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AcpAgentRuntime, type AcpPermissionRequest } from '../../../src/api/chatkit/runtime/AcpAgentRuntime';
import type { StoreContext } from '../../../src/api/chatkit/store';
import { extractAcpWorkerTaskPolicy, LocalAcpRunDevice } from '../../../src/api/runs/LocalAcpRunDevice';
import type { RunExecutionInput } from '../../../src/api/runs/RunExecutionBackend';
import { withOwnedPathsPolicy, withReadOnlyWorkerPolicy } from '../../../src/api/runs/RoutineWorkspaceApprovals';
import { createAcpSuperAgentControlResolver } from '../../../src/api/runs/SuperAgentControlContext';
import { SuperAgentHost, type SuperAgentHostStore, type SuperAgentTaskServicePort } from '../../../src/api/runs/SuperAgentHost';
import { defaultSwarmTierRegistry } from '../../../src/api/runs/SwarmTierPolicy';
import { RunStatus } from '../../../src/api/runs/schema';
import type { RunRecordData } from '../../../src/api/runs/store';
import { TaskStatus, TaskTriggerKind } from '../../../src/api/tasks/schema';
import type { CreateTaskInput, CreateTaskResult } from '../../../src/api/tasks/TaskService';
import type { TaskRecordData } from '../../../src/api/tasks/store';

/** Exact model IDs observed from live `agy acp` 1.5.32 `session/new`. */
const LIVE_AGY_ACP_MODELS = [
  'gemini-4-neon-high',
  'gemini-4-neon-xhigh',
  'gemini-4-neon-medium',
  'gemini-4-neon-low',
  'gemini-4-carbon-medium',
  'gemini-4-carbon-high',
  'gemini-4-carbon-low',
  'gemini-helium-high',
  'gemini-helium-xhigh',
  'gemini-helium-medium',
  'gemini-helium-low',
  'gemini-4-hydrogen-high',
  'gemini-4-hydrogen-xhigh',
  'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-low',
  'gemini-pro-orchestrator-neon',
  'gemini-pro-orchestrator',
  'claude-opus-5-5-low',
  'claude-opus-5-5-medium',
  'claude-opus-5-5-high',
  'claude-sonnet-5-5-low',
  'claude-sonnet-5-5-medium',
  'claude-sonnet-5-5-high',
] as const;

const PERMISSION_OPTIONS: AcpPermissionRequest['options'] = [
  { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'reject-1', name: 'Reject once', kind: 'reject_once' },
];

async function createMockAcpSubagentScript(dir: string, options: {
  unsupportedMethods?: string[];
  permissionCalls?: Array<{ toolCall: Record<string, unknown> }>;
  currentModelId?: string;
  currentModeId?: string;
} = {}): Promise<string> {
  const scriptPath = path.join(dir, 'mock-acp-subagent.mjs');
  const source = `#!/usr/bin/env node
import readline from 'node:readline';

const unsupported = new Set(${JSON.stringify(options.unsupportedMethods ?? [])});
const permissionCalls = ${JSON.stringify(options.permissionCalls ?? [])};
const state = {
  setModelCalls: [],
  setModeCalls: [],
  permissionOutcomes: [],
};

const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let nextClientId = 100;
const pending = new Map();

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    const resolver = pending.get(msg.id);
    if (resolver) {
      pending.delete(msg.id);
      resolver(msg);
    }
    return;
  }
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: 'mock-acp', version: '1.0.0' },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'sess-subagent-1',
        models: {
          currentModelId: ${JSON.stringify(options.currentModelId ?? 'gemini-4-neon-high')},
          availableModels: ${JSON.stringify(LIVE_AGY_ACP_MODELS.map((modelId) => ({ modelId, name: modelId })))},
        },
        modes: {
          currentModeId: ${JSON.stringify(options.currentModeId ?? 'default')},
          availableModes: [
            { id: 'default', name: 'Default' },
            { id: 'accept-edits', name: 'Accept edits' },
            { id: 'auto', name: 'Auto' },
            { id: 'plan', name: 'Plan' },
          ],
        },
      },
    });
    return;
  }
  if (msg.method === 'session/set_model') {
    if (unsupported.has('session/set_model')) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    state.setModelCalls.push(msg.params);
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/set_mode') {
    if (unsupported.has('session/set_mode')) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    state.setModeCalls.push(msg.params);
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    for (const call of permissionCalls) {
      const reqId = nextClientId++;
      const reply = await new Promise((resolve) => {
        pending.set(reqId, resolve);
        send({
          jsonrpc: '2.0',
          id: reqId,
          method: 'session/request_permission',
          params: {
            sessionId: msg.params.sessionId,
            toolCall: call.toolCall,
            options: ${JSON.stringify(PERMISSION_OPTIONS)},
          },
        });
      });
      state.permissionOutcomes.push({
        toolCallId: call.toolCall.toolCallId,
        outcome: reply.result?.outcome,
      });
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: JSON.stringify(state) },
        },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    return;
  }
});
`;
  await writeFile(scriptPath, source, 'utf8');
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

describe('AGY native ACP subagent & worker support', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('resolves helium, neon, carbon, hydrogen, fast, balanced, and strong tiers against live agy acp models', () => {
    expect(defaultSwarmTierRegistry.resolveModel({
      tier: 'helium',
      availableModels: LIVE_AGY_ACP_MODELS,
    })).toEqual({ model: 'gemini-helium-medium', matchedBy: 'tier', tier: 'helium' });

    expect(defaultSwarmTierRegistry.resolveModel({
      tier: 'neon',
      availableModels: LIVE_AGY_ACP_MODELS,
    })).toEqual({ model: 'gemini-4-neon-high', matchedBy: 'tier', tier: 'neon' });

    expect(defaultSwarmTierRegistry.resolveModel({
      tier: 'carbon',
      availableModels: LIVE_AGY_ACP_MODELS,
    })).toEqual({ model: 'gemini-4-carbon-high', matchedBy: 'tier', tier: 'carbon' });

    expect(defaultSwarmTierRegistry.resolveModel({
      tier: 'hydrogen',
      availableModels: LIVE_AGY_ACP_MODELS,
    })).toEqual({ model: 'gemini-4-hydrogen-medium', matchedBy: 'tier', tier: 'hydrogen' });

    expect(defaultSwarmTierRegistry.resolveModel({
      tier: 'fast',
      availableModels: LIVE_AGY_ACP_MODELS,
    })).toEqual({ model: 'gemini-helium-low', matchedBy: 'tier', tier: 'fast' });

    expect(defaultSwarmTierRegistry.resolveModel({
      tier: 'balanced',
      availableModels: LIVE_AGY_ACP_MODELS,
    })).toEqual({ model: 'gemini-helium-medium', matchedBy: 'tier', tier: 'balanced' });

    expect(defaultSwarmTierRegistry.resolveModel({
      tier: 'strong',
      availableModels: LIVE_AGY_ACP_MODELS,
    })).toEqual({ model: 'gemini-4-neon-high', matchedBy: 'tier', tier: 'strong' });

    expect(defaultSwarmTierRegistry.resolveModel({
      requestedModel: 'gemini-helium-low',
      tier: 'strong',
      availableModels: LIVE_AGY_ACP_MODELS,
    })).toEqual({ model: 'gemini-helium-low', matchedBy: 'explicit' });
  });

  it('applies session/set_model from modelTier and enforces plan mode + read-only permissions for scout/verifier', async () => {
    const dir = await makeTempDir('xpod-agy-subagent-');
    const script = await createMockAcpSubagentScript(dir, {
      permissionCalls: [
        { toolCall: { toolCallId: 'tc-read', kind: 'read', title: 'read', rawInput: { path: 'src/index.ts' } } },
        { toolCall: { toolCallId: 'tc-edit', kind: 'edit', title: 'edit', rawInput: { path: 'src/index.ts' } } },
        { toolCall: { toolCallId: 'tc-write', kind: 'other', title: 'write_to_file', rawInput: { path: 'README.md' } } },
        { toolCall: { toolCallId: 'tc-rm', kind: 'execute', title: 'bash', rawInput: { command: 'rm -rf dist' } } },
        { toolCall: { toolCallId: 'tc-git', kind: 'execute', title: 'bash', rawInput: { command: 'git status' } } },
      ],
    });
    const allowAllBridge = {
      requestPermission: vi.fn(async () => ({ outcome: 'selected' as const, optionId: 'allow-1' })),
    };
    const runtime = new AcpAgentRuntime({ permissionBridge: allowAllBridge });
    let text = '';
    for await (const event of runtime.run({
      threadId: 'thread-scout-1',
      prompt: 'Inspect the repository',
      config: {
        workspace: `file://localhost${dir}`,
        runner: { type: 'codebuddy', protocol: 'acp', argv: [process.execPath, script] },
        modelTier: 'helium',
        swarmRole: 'scout',
      },
    })) {
      if (event.type === 'text') text += event.text;
    }

    const observed = JSON.parse(text) as {
      setModelCalls: Array<{ sessionId: string; modelId: string }>;
      setModeCalls: Array<{ sessionId: string; modeId: string }>;
      permissionOutcomes: Array<{ toolCallId: string; outcome: { outcome: string; optionId?: string } }>;
    };
    expect(observed.setModelCalls).toEqual([{ sessionId: 'sess-subagent-1', modelId: 'gemini-helium-medium' }]);
    expect(observed.setModeCalls).toEqual([{ sessionId: 'sess-subagent-1', modeId: 'plan' }]);
    expect(observed.permissionOutcomes).toEqual([
      { toolCallId: 'tc-read', outcome: { outcome: 'selected', optionId: 'allow-1' } },
      { toolCallId: 'tc-edit', outcome: { outcome: 'selected', optionId: 'reject-1' } },
      { toolCallId: 'tc-write', outcome: { outcome: 'selected', optionId: 'reject-1' } },
      { toolCallId: 'tc-rm', outcome: { outcome: 'selected', optionId: 'reject-1' } },
      { toolCallId: 'tc-git', outcome: { outcome: 'selected', optionId: 'allow-1' } },
    ]);
    // Read-only policy stopped write/edit/mutating commands before calling the bridge.
    expect(allowAllBridge.requestPermission).toHaveBeenCalledTimes(2);
  });

  it('skips unknown explicit model and tolerates unsupported set_model / set_mode (-32601)', async () => {
    const dir = await makeTempDir('xpod-agy-subagent-fallback-');
    const script = await createMockAcpSubagentScript(dir, {
      unsupportedMethods: ['session/set_model', 'session/set_mode'],
    });
    const runtime = new AcpAgentRuntime();
    let text = '';
    const errors: string[] = [];
    for await (const event of runtime.run({
      threadId: 'thread-fallback-1',
      prompt: 'Check support',
      config: {
        workspace: `file://localhost${dir}`,
        runner: { type: 'codebuddy', protocol: 'acp', argv: [process.execPath, script] },
        modelTier: 'helium',
        swarmRole: 'verifier',
      },
    })) {
      if (event.type === 'text') text += event.text;
      if (event.type === 'error') errors.push(event.message);
    }
    expect(errors).toEqual([]);
    expect(JSON.parse(text)).toMatchObject({ setModelCalls: [], setModeCalls: [] });

    const script2 = await createMockAcpSubagentScript(dir);
    let text2 = '';
    const errors2: string[] = [];
    for await (const event of runtime.run({
      threadId: 'thread-unknown-model',
      prompt: 'Check unknown model',
      config: {
        workspace: `file://localhost${dir}`,
        runner: { type: 'codebuddy', protocol: 'acp', argv: [process.execPath, script2] },
        model: 'nonexistent-vendor-model',
      },
    })) {
      if (event.type === 'text') text2 += event.text;
      if (event.type === 'error') errors2.push(event.message);
    }
    expect(errors2).toEqual([]);
    expect(JSON.parse(text2).setModelCalls).toEqual([]);
  });

  it('enforces ownedPaths boundaries for builder workers and fails closed without a bridge', async () => {
    const workspace = await makeTempDir('xpod-owned-paths-');
    await mkdir(path.join(workspace, 'src/api/runs'), { recursive: true });
    const allowAll = {
      requestPermission: vi.fn(async () => ({ outcome: 'selected' as const, optionId: 'allow-1' })),
    };
    const bridge = withOwnedPathsPolicy(allowAll, workspace, ['src/api/runs']);
    const signal = new AbortController().signal;

    const allowed = await bridge.requestPermission({
      sessionId: 's1', requestId: 1, options: PERMISSION_OPTIONS,
      toolCall: { toolCallId: 'w1', kind: 'edit', title: 'edit', rawInput: { path: 'src/api/runs/NewFile.ts' } },
    }, signal);
    expect(allowed).toEqual({ outcome: 'selected', optionId: 'allow-1' });

    const outside = await bridge.requestPermission({
      sessionId: 's1', requestId: 2, options: PERMISSION_OPTIONS,
      toolCall: { toolCallId: 'w2', kind: 'edit', title: 'edit', rawInput: { path: 'package.json' } },
    }, signal);
    expect(outside).toEqual({ outcome: 'selected', optionId: 'reject-1' });

    const traversal = await bridge.requestPermission({
      sessionId: 's1', requestId: 3, options: PERMISSION_OPTIONS,
      toolCall: { toolCallId: 'w3', kind: 'edit', title: 'edit', rawInput: { path: '../secrets.env' } },
    }, signal);
    expect(traversal).toEqual({ outcome: 'selected', optionId: 'reject-1' });

    const readOnlyNoBridge = withReadOnlyWorkerPolicy(undefined);
    const readOutcome = await readOnlyNoBridge.requestPermission({
      sessionId: 's1', requestId: 4, options: PERMISSION_OPTIONS,
      toolCall: { toolCallId: 'r1', kind: 'read', title: 'read', rawInput: { path: 'src/api/runs/NewFile.ts' } },
    }, signal);
    expect(readOutcome).toEqual({ outcome: 'selected', optionId: 'reject-1' });
  });

  it('keeps SuperAgent control resolver failing closed for builder, verifier, and scout workers', async () => {
    const resolveCli = vi.fn(() => ({ binDir: '/opt/xpod/bin', readOnlyPaths: ['/opt/xpod/bin'] }));
    const issueInvocation = vi.fn(async () => ({ apiKey: 'xpod_inv_v1.fake' }));
    const storageDir = await makeTempDir('xpod-agy-worker-control-');

    const resolve = (metadata: Record<string, unknown>) => createAcpSuperAgentControlResolver({
      loadTask: async () => ({ metadata }),
      issueInvocation,
      gatewayUrl: 'http://127.0.0.1:3000',
      resolveCli,
    })({
      runId: 'run-w1',
      taskId: 'task-w1',
      threadId: 'thread-w1',
      workspace: 'https://pod.example/alice/work/',
      scope: { webId: 'https://id.example/alice#me', podIri: 'https://pod.example/alice/', deviceId: 'mini' },
      context: {},
      storageDir,
      resolveContext: async () => ({}),
      signal: new AbortController().signal,
    });

    for (const swarmRole of ['builder', 'verifier', 'scout'] as const) {
      expect(await resolve({ agentRole: 'worker', swarmRole, modelTier: 'helium' })).toBeUndefined();
    }
    expect(issueInvocation).not.toHaveBeenCalled();
    expect(resolveCli).not.toHaveBeenCalled();
    expect(await readdir(storageDir)).toEqual([]);
  });

  it('preserves explicit acp:agy runner, swarmRole, and modelTier in SuperAgentHost.dispatchWorkerTask without Gateway fallback', async () => {
    const createdInputs: CreateTaskInput[] = [];
    const createTask = vi.fn(async (input: CreateTaskInput): Promise<CreateTaskResult> => {
      createdInputs.push(input);
      return {
        task: {
          id: `index.ttl#child-${createdInputs.length}`,
          prompt: input.prompt,
          thread: `task/child-${createdInputs.length}/index.ttl#thread`,
          workspace: input.workspace,
          runner: input.runner ?? 'pi:pi',
          status: TaskStatus.ACTIVE,
          triggerKind: TaskTriggerKind.ONCE,
          metadata: input.metadata,
          createdAt: 1,
          updatedAt: 1,
        },
        run: {
          id: `run-${createdInputs.length}`,
          thread: `task/child-${createdInputs.length}/index.ttl#thread`,
          workspace: input.workspace,
          status: RunStatus.QUEUED,
          runner: input.runner ?? 'pi:pi',
          createdAt: 1,
          updatedAt: 1,
        },
      };
    });
    const parentTask: TaskRecordData = {
      id: 'task-sa',
      prompt: 'Coordinate',
      thread: 'task/sa/index.ttl#thread',
      workspace: 'file:///repo',
      runner: 'acp:agy',
      status: TaskStatus.ACTIVE,
      triggerKind: TaskTriggerKind.ONCE,
      authBinding: {
        id: 'binding-sa',
        kind: 'solid-client-credentials',
        webId: 'https://id.example/alice#me',
        clientId: 'client-sa',
        status: 'active',
        createdAt: 1,
      },
      metadata: { agentRole: 'superagent', agentId: 'superagent' },
      createdAt: 1,
      updatedAt: 1,
    };
    const runningRun: RunRecordData = {
      id: 'run-sa',
      thread: 'task/sa/index.ttl#thread',
      workspace: 'file:///repo',
      status: RunStatus.RUNNING,
      runner: 'acp:agy',
      createdAt: 1,
      updatedAt: 1,
    };
    const store = {
      listTasks: vi.fn(async () => []),
      loadTask: vi.fn(async (id: string) => (id === 'task-sa' ? parentTask : undefined)),
      loadRun: vi.fn(async (id: string) => (id === 'run-sa' ? runningRun : undefined)),
      listRuns: vi.fn(async () => [runningRun]),
    } as unknown as SuperAgentHostStore<StoreContext>;
    const listAvailableModels = vi.fn(async () => ['openai/gpt-5', 'deepseek-v4.1-flash']);
    const host = new SuperAgentHost<StoreContext>({
      store,
      taskService: { createTask } as SuperAgentTaskServicePort<StoreContext>,
      listAvailableModels,
    });

    await host.dispatchWorkerTask({
      instruction: 'Audit the auth module',
      targetAgentId: 'agy-scout',
      workspace: 'file:///repo',
      runner: 'acp:agy',
      swarmRole: 'scout',
      modelTier: 'helium',
      ownedPaths: ['src/api/runs'],
      agentRole: 'worker',
      parentTaskId: 'task-sa',
      parentRunId: 'run-sa',
      parentThreadId: 'task/sa/index.ttl#thread',
      causalChain: { rootTriggerId: 'trig-sa', hopCount: 1, maxHops: 4, visitedAgents: ['superagent', 'agy-scout'] },
      storeContext: { userId: 'https://id.example/alice#me' },
    });

    expect(listAvailableModels).not.toHaveBeenCalled();
    expect(createdInputs[0]?.runner).toBe('acp:agy');
    expect(createdInputs[0]?.agentRole).toBe('worker');
    expect(createdInputs[0]?.metadata).toMatchObject({
      swarmRole: 'scout',
      modelTier: 'helium',
      ownedPaths: ['src/api/runs'],
    });
    expect(createdInputs[0]?.metadata?.model).toBeUndefined();

    // Non-vendor runners (pi:pi) still resolve modelTier through the Pod Gateway catalog.
    await host.dispatchWorkerTask({
      instruction: 'Implement helper',
      targetAgentId: 'pi-builder',
      workspace: 'file:///repo',
      runner: 'pi:pi',
      swarmRole: 'builder',
      agentRole: 'worker',
      parentTaskId: 'task-sa',
      parentRunId: 'run-sa',
      parentThreadId: 'task/sa/index.ttl#thread',
      causalChain: { rootTriggerId: 'trig-sa', hopCount: 1, maxHops: 4, visitedAgents: ['superagent', 'agy-scout'] },
      storeContext: { userId: 'https://id.example/alice#me' },
    });
    expect(listAvailableModels).toHaveBeenCalledOnce();
    expect(createdInputs[1]?.metadata).toMatchObject({
      modelTier: 'deepseek',
      model: 'deepseek-v4.1-flash',
    });
  });

  it('forwards worker task policy through LocalAcpRunDevice without injecting SuperAgent control', async () => {
    const dir = await makeTempDir('xpod-agy-device-worker-');
    const scope = { webId: 'https://id.example/alice/profile/card#me', podIri: 'https://pod.example/alice/', deviceId: 'mini' };
    const context: StoreContext = { userId: scope.webId, auth: { type: 'solid', webId: scope.webId, authorizedPodUrl: scope.podIri } };
    const capturedInputs: RunExecutionInput[] = [];
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });

    const device = await LocalAcpRunDevice.open({
      storageDir: path.join(dir, 'scope'),
      scope,
      registry: {
        hasProbedRuntime: (id) => id === 'agy',
        start: async function* (input) {
          capturedInputs.push(input);
          input.localExecution?.confirmTurnCompleted?.();
          yield { type: 'text', text: 'Verified.' };
        },
      },
      resolveContext: async () => context,
      resolveSuperAgentControl: async () => undefined,
      resolveTaskPolicy: async () => extractAcpWorkerTaskPolicy({
        modelTier: 'helium',
        swarmRole: 'verifier',
        ownedPaths: ['src/api/runs'],
      }),
      syncNextProjection: async (outbox) => outbox.syncNext(async (projection) => {
        if (projection.status === 'completed') resolveDone();
        return { runId: projection.runId, version: projection.version };
      }),
    });

    try {
      device.accept({
        requestId: 'req-agy-worker-1',
        runId: 'task/w1/2026/12/25/runs.ttl#run_w1',
        targetDeviceId: 'mini',
        body: 'Verify changes read-only',
        projection: {
          thread: 'https://pod.example/alice/.data/chat/w1/index.ttl#this',
          task: 'https://pod.example/alice/.data/tasks/index.ttl#w1',
          workspace: 'https://pod.example/alice/.data/workspaces/xpod#this',
          runner: 'acp:agy',
          createdAt: Math.floor(Date.now() / 1_000),
        },
      }, scope);
      await Promise.race([
        done,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for worker run')), 5_000)),
      ]);

      expect(capturedInputs).toHaveLength(1);
      expect(capturedInputs[0]?.config).toEqual({
        workspace: 'https://pod.example/alice/.data/workspaces/xpod#this',
        runner: { protocol: 'acp', type: 'agy' },
        agentRole: 'worker',
        modelTier: 'helium',
        swarmRole: 'verifier',
        ownedPaths: ['src/api/runs'],
      });
      expect(capturedInputs[0]?.localExecution?.superAgentControl).toBeUndefined();
    } finally {
      await device.close();
    }
  });
});
