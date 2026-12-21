import { describe, expect, it, vi } from 'vitest';
import { ApiServer } from '../../../src/api/ApiServer';
import { AuthMiddleware } from '../../../src/api/middleware/AuthMiddleware';
import { GatewayApiKeyAuthenticator } from '../../../src/api/ai-gateway/auth/GatewayApiKeyAuthenticator';
import { AesInvocationTokenCodec } from '../../../src/api/ai-gateway/auth/InvocationTokenCodec';
import type { StoreContext } from '../../../src/api/chatkit/store';
import { registerPodInvocationProxyRoutes } from '../../../src/api/handlers/PodInvocationProxyHandler';
import { SuperAgentHost, type SuperAgentHostStore, type SuperAgentTaskServicePort } from '../../../src/api/runs/SuperAgentHost';
import { buildSuperAgentCliInstructions } from '../../../src/api/runs/SuperAgentControlContext';
import { RunStatus } from '../../../src/api/runs/schema';
import type { RunRecordData } from '../../../src/api/runs/store';
import { TaskStatus, TaskTriggerKind } from '../../../src/api/tasks/schema';
import type { CreateTaskInput, CreateTaskResult } from '../../../src/api/tasks/TaskService';
import type { TaskRecordData } from '../../../src/api/tasks/store';
import { buildTaskDispatchSparqlUpdate } from '../../../src/cli/commands/task';

const WEB_ID = 'https://id.example/alice/profile/card#me';
const POD_URL = 'https://storage.example/alice/';
const TASK_INDEX_PATH = '/alice/.data/task/index.ttl';
const TASK_CREDENTIAL_REF = 'taskcred_swarm_cli_wiring_1';
const READ_ONLY_DISALLOWED_TOOLS = ['write', 'edit', 'multi_edit', 'patch', 'delete_file'] as const;

describe('Swarm CLI dispatch wiring', () => {
  it('buildTaskDispatchSparqlUpdate emits swarmRole and modelTier only when provided', () => {
    const withSwarm = buildTaskDispatchSparqlUpdate({
      instruction: 'Verify feature independently',
      targetAgentId: 'verifier-1',
      swarmRole: 'verifier',
      modelTier: 'hydrogen',
    });
    expect(withSwarm).toContain('udfs:swarmRole "verifier"');
    expect(withSwarm).toContain('udfs:modelTier "hydrogen"');

    const withoutSwarm = buildTaskDispatchSparqlUpdate({
      instruction: 'Implement feature',
      targetAgentId: 'builder-1',
    });
    expect(withoutSwarm).not.toContain('udfs:swarmRole');
    expect(withoutSwarm).not.toContain('udfs:modelTier');
  });

  it('buildSuperAgentCliInstructions advertises --swarm-role and --model-tier', () => {
    const instructions = buildSuperAgentCliInstructions();
    expect(instructions).toContain('--swarm-role');
    expect(instructions).toContain('--model-tier');
  });

  it('dispatches verifier/scout swarm roles with tier resolution and rejects invalid raw roles', async () => {
    const createdInputs: CreateTaskInput[] = [];
    const createTask = vi.fn(async (input: CreateTaskInput): Promise<CreateTaskResult> => {
      createdInputs.push(input);
      const seq = createdInputs.length;
      const thread = `task/task-child-${seq}/index.ttl#thread-${seq}`;
      return {
        task: {
          id: `index.ttl#task-child-${seq}`,
          prompt: input.prompt,
          thread,
          workspace: input.workspace,
          runner: input.runner ?? 'pi:pi',
          status: TaskStatus.ACTIVE,
          triggerKind: TaskTriggerKind.ONCE,
          metadata: input.metadata,
          createdAt: 1,
          updatedAt: 1,
        },
        run: {
          id: `run-child-${seq}`,
          thread,
          workspace: input.workspace,
          status: RunStatus.QUEUED,
          runner: input.runner ?? 'pi:pi',
          createdAt: 1,
          updatedAt: 1,
        },
      };
    });
    const taskService: SuperAgentTaskServicePort<StoreContext> = { createTask };

    const parentTask: TaskRecordData = {
      id: 'task-root',
      prompt: 'Orchestrate swarm workers',
      thread: 'task/task-root/index.ttl#thread-root',
      workspace: 'file:///repo',
      runner: 'pi:pi',
      status: TaskStatus.ACTIVE,
      triggerKind: TaskTriggerKind.ONCE,
      metadata: { agentRole: 'superagent', agentId: 'superagent' },
      createdAt: 1,
      updatedAt: 1,
    };
    const runningRun: RunRecordData = {
      id: 'run-root',
      thread: 'task/task-root/index.ttl#thread-root',
      workspace: 'file:///repo',
      status: RunStatus.RUNNING,
      runner: 'pi:pi',
      createdAt: 1,
      updatedAt: 1,
    };
    const store = {
      listTasks: vi.fn(async () => []),
      loadTask: vi.fn(async (taskId: string) => (taskId === 'task-root' ? parentTask : undefined)),
      loadRun: vi.fn(async (runId: string) => (runId === 'run-root' ? runningRun : undefined)),
      listRuns: vi.fn(async () => [runningRun]),
    } as unknown as SuperAgentHostStore<StoreContext>;

    const superAgentHost = new SuperAgentHost<StoreContext>({
      store,
      taskService,
      listAvailableModels: async () => ['deepseek-v4.1-flash', 'gemini-3-flash-preview'],
    });

    const codec = new AesInvocationTokenCodec({
      active: { kid: 'swarm-k1', secret: '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef' },
    });
    const server = new ApiServer({
      port: 0,
      host: '127.0.0.1',
      authMiddleware: new AuthMiddleware({
        authenticator: new GatewayApiKeyAuthenticator({
          deployment: 'local',
          invocationTokenCodec: codec,
        }),
      }),
    });
    registerPodInvocationProxyRoutes(server, {
      superAgentHost,
      store,
      podAccess: { getPodFetch: async () => (async () => new Response(null, { status: 200 })) as unknown as typeof fetch },
      podBaseUrlResolver: async (owner) => (owner === WEB_ID ? POD_URL : undefined),
    });

    await server.start();
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      await server.stop();
      throw new Error('Failed to start Swarm CLI dispatch test server');
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const now = new Date();
      const token = codec.encode({
        deployment: 'local',
        audience: baseUrl,
        issuer: baseUrl,
        webId: WEB_ID,
        podUrl: POD_URL,
        scopes: ['models:read', 'inference:write', 'orchestrate:tasks'],
        issuedAt: now,
        expiresAt: new Date(now.getTime() + 600_000),
        taskCredential: { credentialRef: TASK_CREDENTIAL_REF, version: 1 },
        actor: {
          agentRole: 'superagent',
          agentId: 'superagent',
          runId: 'run-root',
          threadId: 'task/task-root/index.ttl#thread-root',
          taskId: 'task-root',
        },
      });

      const dispatch = async (body: string): Promise<Response> => fetch(`${baseUrl}${TASK_INDEX_PATH}`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/sparql-update',
        },
        body,
      });

      // Case A: verifier swarm role defaults to the hydrogen tier and read-only tools.
      const verifierRes = await dispatch(buildTaskDispatchSparqlUpdate({
        instruction: 'Verify feature independently',
        targetAgentId: 'verifier-1',
        swarmRole: 'verifier',
      }));
      expect(verifierRes.status).toBe(201);
      expect(createTask).toHaveBeenCalledTimes(1);
      const verifierMeta = createdInputs[0]!.metadata as Record<string, unknown>;
      expect(verifierMeta.swarmRole).toBe('verifier');
      expect(verifierMeta.disallowedTools).toEqual(expect.arrayContaining([...READ_ONLY_DISALLOWED_TOOLS]));
      expect(verifierMeta.model).toBe('gemini-3-flash-preview');
      expect(verifierMeta.modelTier).toBe('hydrogen');

      // Case B: scout with an explicit deepseek tier resolves the deepseek model.
      const scoutRes = await dispatch(buildTaskDispatchSparqlUpdate({
        instruction: 'Scout repository structure',
        targetAgentId: 'scout-1',
        swarmRole: 'scout',
        modelTier: 'deepseek',
      }));
      expect(scoutRes.status).toBe(201);
      expect(createTask).toHaveBeenCalledTimes(2);
      const scoutMeta = createdInputs[1]!.metadata as Record<string, unknown>;
      expect(scoutMeta.swarmRole).toBe('scout');
      expect(scoutMeta.disallowedTools).toEqual(expect.arrayContaining([...READ_ONLY_DISALLOWED_TOOLS]));
      expect(scoutMeta.model).toBe('deepseek-v4.1-flash');
      expect(scoutMeta.modelTier).toBe('deepseek');

      // Case C: raw SPARQL with an invalid swarmRole is rejected without creating a task.
      const invalidRes = await dispatch(`PREFIX udfs: <https://undefineds.co/ns#>
INSERT DATA {
  <#admin-1> a udfs:Task ; udfs:instruction "Escalate privileges" ; udfs:metadata <#admin-1-meta> .
  <#admin-1-meta> udfs:agentId "worker-admin" ; udfs:swarmRole "admin" .
}`);
      expect(invalidRes.status).toBe(400);
      expect(await invalidRes.text()).toContain('INVALID_ARGUMENT');
      expect(createTask).toHaveBeenCalledTimes(2);
    } finally {
      await server.stop();
    }
  });
});
