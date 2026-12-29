import { mkdtemp, readdir, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StoreContext } from '../../../src/api/chatkit/store';
import { PATH_FALLBACK } from '../../../src/api/runs/AgentProcessSupervisor';
import { LocalAcpRunDevice } from '../../../src/api/runs/LocalAcpRunDevice';
import type { RunExecutionInput } from '../../../src/api/runs/RunExecutionBackend';
import {
  buildSuperAgentCliInstructions,
  buildSuperAgentControlEnv,
  createAcpSuperAgentControlResolver,
  formatAcpSuperAgentPrompt,
  type SuperAgentControlBinding,
} from '../../../src/api/runs/SuperAgentControlContext';

describe('ACP SuperAgent control surface', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('builds allowlisted SuperAgent control env and fails closed on an incomplete binding', () => {
    const valid: SuperAgentControlBinding = {
      agentRole: 'superagent',
      podUrl: 'https://pod.undefineds.cn/ganlu/',
      gatewayUrl: 'http://127.0.0.1:41002/',
      credentialFile: '/private/run/credential',
      runId: 'task/t1/runs.ttl#run_1',
      taskId: 'index.ttl#t1',
      threadId: 'task/t1/index.ttl#thread_1',
      cliBinDir: '/opt/xpod/bin',
    };
    const env = buildSuperAgentControlEnv(valid, '/usr/bin:/bin');
    expect(env).toEqual({
      XPOD_AGENT_ROLE: 'superagent',
      XPOD_POD_URL: 'https://pod.undefineds.cn/ganlu/',
      XPOD_GATEWAY_URL: 'http://127.0.0.1:41002',
      XPOD_AGENT_CREDENTIAL_FILE: '/private/run/credential',
      XPOD_RUN_ID: 'task/t1/runs.ttl#run_1',
      XPOD_TASK_ID: 'index.ttl#t1',
      XPOD_THREAD_ID: 'task/t1/index.ttl#thread_1',
      PATH: '/opt/xpod/bin:/usr/bin:/bin',
    });

    // Agents drop variables with credential-shaped names before they start a command.
    expect(Object.keys(env).filter(name => /KEY|PASSWORD|SECRET|TOKEN/iu.test(name))).toEqual([]);

    expect(buildSuperAgentControlEnv({ ...valid, credentialFile: 'relative/credential' })).toEqual({});
    expect(buildSuperAgentControlEnv({ ...valid, gatewayUrl: 'https://id.undefineds.cn/' })).toEqual({});
    expect(buildSuperAgentControlEnv({ ...valid, podUrl: 'file:///etc/passwd' })).toEqual({});
  });

  it('resolves the xpod command only for a SuperAgent Task', async () => {
    const cli = { binDir: '/opt/xpod/bin', readOnlyPaths: [ '/opt/xpod/bin', '/opt/xpod/dist' ] };
    const resolveCli = vi.fn(() => cli);
    const issueInvocation = vi.fn(async (): Promise<{ apiKey?: string }> => ({ apiKey: 'xpod_inv_v1.fake' }));
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'xpod-agy-control-'));
    tempDirs.push(storageDir);
    const resolve = (metadata: Record<string, unknown>) => createAcpSuperAgentControlResolver({
      loadTask: async () => ({ metadata }), issueInvocation, gatewayUrl: 'https://id.example', resolveCli,
    })({
      runId: 'run-1', taskId: 'task-1', threadId: 'thread-1', workspace: 'https://pod.example/alice/work/',
      scope: { webId: 'https://id.example/alice#me', podIri: 'https://pod.example/alice/', deviceId: 'mac-mini' },
      context: {}, storageDir, resolveContext: async () => ({}), signal: new AbortController().signal,
    });

    expect(await resolve({ agentRole: 'worker', agentId: 'builder' })).toBeUndefined();
    expect(await resolve({})).toBeUndefined();
    expect(resolveCli).not.toHaveBeenCalled();
    expect(issueInvocation).not.toHaveBeenCalled();
    // A worker leaves no relay and no credential behind.
    expect(await readdir(storageDir)).toEqual([]);

    const control = (await resolve({ agentRole: 'superagent' }))!;
    const { binding } = control;
    await control.close();
    expect(resolveCli).toHaveBeenCalledOnce();
    expect(binding).toMatchObject({ cliBinDir: cli.binDir, cliReadOnlyPaths: cli.readOnlyPaths });
    expect(buildSuperAgentControlEnv(binding, PATH_FALLBACK).PATH).toBe(`/opt/xpod/bin:${PATH_FALLBACK}`);

    // A confirmed SuperAgent without a usable credential must not continue as a worker.
    issueInvocation.mockResolvedValueOnce({ apiKey: 'sk-fake-provider-key' });
    await expect(resolve({ agentRole: 'superagent' })).rejects.toThrow('could not be issued');
    issueInvocation.mockRejectedValueOnce(new Error('fake issuer failure'));
    await expect(resolve({ agentRole: 'superagent' })).rejects.toThrow('could not be issued');
    expect(resolveCli).toHaveBeenCalledOnce();
  });

  it('prepends neutral SuperAgent CLI briefing only on initial turns, not continuations', () => {
    const binding: SuperAgentControlBinding = {
      agentRole: 'superagent',
      podUrl: 'https://pod.undefineds.cn/ganlu/',
      gatewayUrl: 'http://127.0.0.1:41002',
      credentialFile: '/private/run/credential',
      runId: 'run-1',
    };
    const initial = formatAcpSuperAgentPrompt('Coordinate the MVP workers', binding, false);
    expect(initial).toContain('[Xpod SuperAgent Control Context]');
    expect(initial).toContain('xpod task dispatch');
    expect(initial).toContain('xpod superagent workers --json');
    expect(initial).toContain('deterministic `code` gate Evidence');
    expect(initial).toContain('Coordinate the MVP workers');

    const continued = formatAcpSuperAgentPrompt('Follow up on worker 2', binding, true);
    expect(continued).toBe('Follow up on worker 2');

    expect(buildSuperAgentCliInstructions({ includeSwarmControl: false })).toContain('xpod rdf sparql');
  });

  it('briefs the SuperAgent to claim control, place Workers in the background and always report', () => {
    const binding: SuperAgentControlBinding = {
      agentRole: 'superagent',
      podUrl: 'https://pod.undefineds.cn/ganlu/',
      gatewayUrl: 'http://127.0.0.1:41002',
      credentialFile: '/private/run/credential',
      runId: 'run-1',
    };
    const briefing = formatAcpSuperAgentPrompt('Review the Worker result', binding, false);
    expect(briefing).toContain('xpod superagent claim --json');
    expect(briefing).toContain('STALE_SUPERVISOR');
    expect(briefing).toContain('--target-agent worker --runner <runner> --execution-device <deviceId> --model <model> --no-wait-for-completion');
    expect(briefing).toContain('xpod superagent grant-reviewer');
    expect(briefing).toContain('--reviewer-run-id <reviewerRunId>');
    expect(briefing).not.toContain('always submit `xpod report submit`');

    const withoutSwarmControl = buildSuperAgentCliInstructions({ includeSwarmControl: false });
    expect(withoutSwarmControl).not.toContain('xpod superagent claim --json');
    expect(withoutSwarmControl).not.toContain('STALE_SUPERVISOR');
    expect(withoutSwarmControl).not.toContain('--target-agent worker --runner <runner> --execution-device <deviceId> --model <model> --no-wait-for-completion');
    expect(withoutSwarmControl).not.toContain('xpod superagent grant-reviewer');
  });

  it.each(['agy', 'codex'] as const)('wires acp:%s SuperAgent control binding through LocalAcpRunDevice without opening Xpod model access', async (runner) => {
    const openModelAccess = vi.fn(async () => undefined);
    const dir = await mkdtemp(path.join(os.tmpdir(), `xpod-${runner}-superagent-`));
    tempDirs.push(dir);
    const scope = { webId: 'https://id.example/alice/profile/card#me', podIri: 'https://pod.example/alice/', deviceId: 'mac-mini' };
    const context: StoreContext = { userId: scope.webId, auth: { type: 'solid', webId: scope.webId, authorizedPodUrl: scope.podIri } };

    const capturedInputs: RunExecutionInput[] = [];
    const closeControl = vi.fn(async () => undefined);
    const projectedStatuses: string[] = [];

    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });

    const device = await LocalAcpRunDevice.open({
      storageDir: path.join(dir, 'scope'),
      scope,
      registry: {
        hasProbedRuntime: (id) => id === runner,
        start: async function* (input) {
          capturedInputs.push(input);
          input.localExecution?.confirmTurnCompleted?.();
          yield { type: 'text', text: 'Dispatched DeepSeek builder worker and verified code gate.' };
        },
      },
      resolveContext: async () => context,
      openModelAccess,
      resolveSuperAgentControl: async ({ runId, taskId, threadId }) => ({
        binding: {
          agentRole: 'superagent',
          podUrl: scope.podIri,
          gatewayUrl: 'http://127.0.0.1:41002',
          credentialFile: '/private/run/credential',
          runId,
          taskId,
          threadId,
        },
        close: closeControl,
      }),
      syncNextProjection: async (outbox) => {
        return outbox.syncNext(async (projection) => {
          projectedStatuses.push(projection.status);
          if (projection.status === 'completed') resolveDone();
          return { runId: projection.runId, version: projection.version };
        });
      },
    });

    try {
      device.accept({
        requestId: `req-${runner}-sa-1`,
        runId: `task/sa/2026/12/10/runs.ttl#run_${runner}_1`,
        targetDeviceId: 'mac-mini',
        body: 'Review blueprint and dispatch builder worker',
        projection: {
          thread: 'https://pod.example/alice/.data/chat/sa/index.ttl#this',
          task: 'https://pod.example/alice/.data/tasks/index.ttl#sa',
          workspace: 'https://pod.example/alice/.data/workspaces/xpod#this',
          runner: `acp:${runner}`,
          createdAt: Math.floor(Date.now() / 1_000),
        },
      }, scope);

      await Promise.race([
        done,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for ACP SuperAgent completion')), 5_000)),
      ]);

      expect(capturedInputs).toHaveLength(1);
      const started = capturedInputs[0]!;
      expect(started.config.runner).toEqual({ protocol: 'acp', type: runner });
      expect(started.config.agentRole).toBe('superagent');
      expect(started.localExecution?.superAgentControl).toMatchObject({
        agentRole: 'superagent',
        podUrl: scope.podIri,
        credentialFile: '/private/run/credential',
      });
      // Control ends with the Run, before its result is published.
      expect(closeControl).toHaveBeenCalledOnce();
      expect(started.prompt).toContain('[Xpod SuperAgent Control Context]');
      expect(started.prompt).toContain('Review blueprint and dispatch builder worker');
      expect(projectedStatuses).toContain('completed');
      // These ACP adapters use their own login for inference.
      expect(openModelAccess).not.toHaveBeenCalled();
      expect(started.localExecution).not.toHaveProperty('modelAccess');
    } finally {
      await device.close();
    }
  });
});
