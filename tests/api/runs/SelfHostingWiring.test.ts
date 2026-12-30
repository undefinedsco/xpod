import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createAcpSuperAgentControlResolver } from '../../../src/api/runs/SuperAgentControlContext';
import { normalizeActorContext } from '../../../src/api/ai-gateway/auth/InvocationTokenCodec';
import { SuperAgentHost, type SuperAgentHostStore, type SuperAgentTaskServicePort } from '../../../src/api/runs/SuperAgentHost';
import { createRootCausalChain } from '../../../src/api/runs/CausalChain';
import { createSystemNotificationRuntime } from '../../../src/api/handlers/SystemNotificationHandler';
import type { SystemNotificationEvent } from '../../../src/notifications/SystemNotificationChannel';
import { TaskStatus } from '../../../src/api/tasks/schema';
import { TaskAuthBindingKind, TaskAuthBindingStatus } from '../../../src/api/tasks/TaskAuthBinding';
import type { TaskRecordData } from '../../../src/api/tasks/store';

const MOCK_AUTH_BINDING = {
  id: 'binding-test-1',
  kind: TaskAuthBindingKind.SOLID_CLIENT_CREDENTIALS,
  webId: 'https://id.example/alice/profile/card#me',
  clientId: 'client-1',
  status: TaskAuthBindingStatus.ACTIVE,
  createdAt: 1,
};

describe('Self-hosting runtime wiring', () => {
  it('resolveAcpSuperAgentControl opens scoped control for superagent tasks and fails closed for workers', async () => {
    const tasks = new Map<string, { metadata?: Record<string, unknown> }>([
      ['task-super', { metadata: { agentRole: 'superagent', agentId: 'superagent' } }],
      ['task-worker', { metadata: { agentRole: 'worker', agentId: 'builder-1' } }],
    ]);
    const issueInvocation = vi.fn(async (ctx: { actor: { agentRole: string; agentId: string; taskId?: string } }) => {
      normalizeActorContext(ctx.actor);
      return {
        apiKey: `xpod_inv_v1.scoped-${ctx.actor.taskId}`,
        baseUrl: 'http://127.0.0.1:3000/v1',
      };
    });
    const resolver = createAcpSuperAgentControlResolver<Record<string, unknown>>({
      loadTask: async (taskId) => tasks.get(taskId),
      issueInvocation,
      gatewayUrl: 'http://127.0.0.1:3000/v1',
    });

    const controller = new AbortController();
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'xpod-self-hosting-'));
    onTestFinished(() => rm(storageDir, { recursive: true, force: true }));
    const device = { storageDir, resolveContext: async () => ({}) };
    const control = (await resolver({
      runId: 'run-1',
      taskId: 'task-super',
      threadId: 'thread-1',
      workspace: 'file:///repo',
      scope: { webId: 'https://id.example/alice/profile/card#me', podIri: 'https://pod.example/alice/', deviceId: 'mac-mini' },
      context: {},
      ...device,
      signal: controller.signal,
    }))!;
    const { credentialFile, gatewayUrl, ...binding } = control.binding;
    expect(binding).toEqual({
      agentRole: 'superagent',
      podUrl: 'https://pod.example/alice/',
      runId: 'run-1',
      taskId: 'task-super',
      threadId: 'thread-1',
    });
    expect(gatewayUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
    // The short-lived credential stays in the host; the file only opens this Run's relay.
    expect(await readFile(credentialFile, 'utf8')).not.toContain('xpod_inv_v1.');
    await control.close();
    expect(issueInvocation).toHaveBeenCalledWith(expect.objectContaining({
      actor: expect.objectContaining({ agentRole: 'superagent', agentId: 'superagent', taskId: 'task-super' }),
    }));

    // Worker tasks must fail closed and never receive SuperAgent control credentials.
    const workerBinding = await resolver({
      runId: 'run-2',
      taskId: 'task-worker',
      threadId: 'thread-1',
      workspace: 'file:///repo',
      scope: { webId: 'https://id.example/alice/profile/card#me', podIri: 'https://pod.example/alice/', deviceId: 'mac-mini' },
      context: {},
      ...device,
      signal: controller.signal,
    });
    expect(workerBinding).toBeUndefined();

    // Unlinked runs (no taskId) also fail closed.
    const unlinked = await resolver({
      runId: 'run-3',
      threadId: 'thread-1',
      workspace: 'file:///repo',
      scope: { webId: 'https://id.example/alice/profile/card#me', podIri: 'https://pod.example/alice/', deviceId: 'mac-mini' },
      context: {},
      ...device,
      signal: controller.signal,
    });
    expect(unlinked).toBeUndefined();
  });

  it('resolves Swarm model tiers (deepseek / hydrogen) from user Pod available models during dispatchWorkerTask', async () => {
    const createdInputs: Array<Record<string, unknown>> = [];
    const store = {
      listTasks: vi.fn(async () => ({ data: [], has_more: false })),
      loadTask: vi.fn(async () => undefined),
      loadRun: vi.fn(async () => undefined),
    } as unknown as SuperAgentHostStore;
    const taskService: SuperAgentTaskServicePort = {
      createTask: vi.fn(async (input) => {
        createdInputs.push(input as unknown as Record<string, unknown>);
        return {
          task: {
            id: `task-${createdInputs.length}`,
            thread: 'thread-child',
            status: TaskStatus.ACTIVE,
            workspace: input.workspace,
            runner: input.runner,
            triggerKind: input.triggerKind,
            createdAt: 1,
            updatedAt: 1,
          } as unknown as TaskRecordData,
          run: { id: `run-${createdInputs.length}`, status: 'queued' } as any,
        };
      }),
    };

    const host = new SuperAgentHost({
      store,
      taskService,
      resolveAuthBinding: async () => MOCK_AUTH_BINDING,
      listAvailableModels: async () => ['deepseek-v3.2', 'gemini-3-flash-preview', 'claude-sonnet-4'],
    });

    const chain = createRootCausalChain({ rootTriggerId: 'root-1', agentId: 'superagent' });
    await host.dispatchWorkerTask({
      instruction: 'Implement feature X',
      targetAgentId: 'builder-1',
      workspace: 'file:///repo',
      swarmRole: 'builder',
      agentRole: 'worker',
      parentTaskId: 'root-1',
      parentRunId: 'run-root',
      parentThreadId: 'thread-root',
      causalChain: chain,
      storeContext: {},
    });
    await host.dispatchWorkerTask({
      instruction: 'Verify feature X independently',
      targetAgentId: 'verifier-1',
      workspace: 'file:///repo',
      swarmRole: 'verifier',
      agentRole: 'worker',
      parentTaskId: 'root-1',
      parentRunId: 'run-root',
      parentThreadId: 'thread-root',
      causalChain: chain,
      storeContext: {},
    });

    const builderMeta = createdInputs[0]!.metadata as Record<string, unknown>;
    expect(builderMeta.model).toBe('deepseek-v3.2');
    expect(builderMeta.modelTier).toBe('deepseek');

    const verifierMeta = createdInputs[1]!.metadata as Record<string, unknown>;
    expect(verifierMeta.model).toBe('gemini-3-flash-preview');
    expect(verifierMeta.modelTier).toBe('hydrogen');
    expect(verifierMeta.disallowedTools).toEqual(expect.arrayContaining(['write', 'edit']));
  });

  it('runs DeterministicCodeGate on completed workers, persists Evidence, and includes verdict in reverse-wake prompt', async () => {
    const savedEvidences: Array<Record<string, unknown>> = [];
    const createdWakeTasks: Array<Record<string, unknown>> = [];
    const sourceTask = {
      id: 'task-worker-1',
      thread: 'thread-worker-1',
      status: TaskStatus.ACTIVE,
      workspace: 'file:///repo',
      runner: 'pi:pi',
      metadata: {
        agentRole: 'worker',
        ownedPaths: ['src/feature.ts'],
      },
    } as unknown as TaskRecordData;

    const store = {
      loadTask: vi.fn(async (id: string) => (id === 'task-worker-1' ? sourceTask : undefined)),
      loadRun: vi.fn(async () => undefined),
      listEvidence: vi.fn(async () => []),
      saveEvidence: vi.fn(async (_ctx: unknown, input: Record<string, unknown>) => {
        const id = `ev-${savedEvidences.length + 1}`;
        savedEvidences.push({ id, ...input });
        return { id, ...input };
      }),
    } as unknown as SuperAgentHostStore;

    const taskService: SuperAgentTaskServicePort = {
      createTask: vi.fn(async (input) => {
        createdWakeTasks.push(input as unknown as Record<string, unknown>);
        return {
          task: { id: 'task-wake-1', thread: 'thread-wake-1', status: TaskStatus.ACTIVE } as TaskRecordData,
          run: { id: 'run-wake-1', status: 'queued' } as any,
        };
      }),
    };

    const runCodeGate = vi.fn(async (input) => ({
      passed: false,
      durationMs: 12,
      changedFiles: ['src/feature.ts', 'src/outside.ts'],
      checks: [{
        id: 'owned-paths-boundary',
        kind: 'owned-paths-boundary' as const,
        passed: false,
        durationMs: 5,
        summary: 'Modified files outside ownedPaths: src/outside.ts',
        violations: ['src/outside.ts'],
      }],
      summary: `0/1 checks passed (failed: owned-paths-boundary) in ${input.workspaceDir}`,
    }));

    const host = new SuperAgentHost({
      store,
      taskService,
      resolveAuthBinding: async () => MOCK_AUTH_BINDING,
      runCodeGate,
    });

    const outcome = await host.handleRunFinished({
      runId: 'run-worker-1',
      taskId: 'task-worker-1',
      parentTaskId: 'task-root',
      parentRunId: 'run-root',
      threadId: 'thread-worker-1',
      status: 'completed',
      agentId: 'builder-1',
      notifyAgentId: 'superagent',
      workspace: 'file:///repo',
      outputSummary: 'Implemented feature',
      causalChain: createRootCausalChain({ rootTriggerId: 'task-root', agentId: 'builder-1' }),
      finishedAt: Date.now() / 1000,
    }, {});

    expect(runCodeGate).toHaveBeenCalledWith(expect.objectContaining({
      workspaceDir: '/repo',
      ownedPaths: ['src/feature.ts'],
    }));
    expect(outcome.woken).toBe(true);
    expect(outcome.evidenceIds).toHaveLength(1);
    const codeGateEvidence = savedEvidences.find((item) => item.source === 'deterministic_code_gate');
    expect(codeGateEvidence).toBeTruthy();
    expect(codeGateEvidence?.outcome).toBe('failed');
    expect(String(createdWakeTasks[0]?.prompt)).toContain('Deterministic code gate: FAILED');
  });

  it('createSystemNotificationRuntime dispatches run_completed and approval_required events to registered channels', async () => {
    const sentEmails: Array<{ to: string; subject: string }> = [];
    const runtime = createSystemNotificationRuntime({
      publicOrigin: 'https://id.undefineds.cn',
      sendEmail: async (msg) => {
        sentEmails.push({ to: msg.recipient, subject: msg.subject });
      },
    });
    const webId = 'https://id.undefineds.cn/alice/profile/card#me';
    await runtime.email.preferences.set(webId, {
      address: 'alice@example.com',
      enabled: true,
      events: ['approval_required', 'run_completed'],
    });

    const event: SystemNotificationEvent = {
      kind: 'approval_required',
      title: '需要审批：git push',
      body: 'Worker 请求推送变更',
      runId: 'run-1',
      approvalId: 'https://pod.undefineds.cn/alice/approval/1',
      priority: 'high',
      createdAt: Date.now(),
    };
    const results = await runtime.dispatcher.dispatch(webId, event);
    expect(results.some((r) => r.channelId === 'email' && r.delivered === 1)).toBe(true);
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]?.to).toBe('alice@example.com');
  });
});
