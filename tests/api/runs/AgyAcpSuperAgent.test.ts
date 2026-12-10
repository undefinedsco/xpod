import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StoreContext } from '../../../src/api/chatkit/store';
import { LocalAcpRunDevice } from '../../../src/api/runs/LocalAcpRunDevice';
import type { RunExecutionInput } from '../../../src/api/runs/RunExecutionBackend';
import {
  buildSuperAgentCliInstructions,
  buildSuperAgentControlEnv,
  formatAcpSuperAgentPrompt,
  type SuperAgentControlBinding,
} from '../../../src/api/runs/SuperAgentControlContext';

describe('AGY ACP SuperAgent control surface', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('builds allowlisted SuperAgent control env and fails closed on non-invocation tokens', () => {
    const valid: SuperAgentControlBinding = {
      agentRole: 'superagent',
      podUrl: 'https://pod.undefineds.cn/ganlu/',
      gatewayUrl: 'https://id.undefineds.cn/',
      invocationToken: 'xpod_inv_v1.signed-payload',
      runId: 'task/t1/runs.ttl#run_1',
      taskId: 'index.ttl#t1',
      threadId: 'task/t1/index.ttl#thread_1',
      cliBinDir: '/opt/xpod/bin',
    };
    const env = buildSuperAgentControlEnv(valid, '/usr/bin:/bin');
    expect(env).toEqual({
      XPOD_AGENT_ROLE: 'superagent',
      XPOD_POD_URL: 'https://pod.undefineds.cn/ganlu/',
      XPOD_GATEWAY_URL: 'https://id.undefineds.cn',
      XPOD_INVOCATION_TOKEN: 'xpod_inv_v1.signed-payload',
      XPOD_RUN_ID: 'task/t1/runs.ttl#run_1',
      XPOD_TASK_ID: 'index.ttl#t1',
      XPOD_THREAD_ID: 'task/t1/index.ttl#thread_1',
      PATH: '/opt/xpod/bin:/usr/bin:/bin',
    });

    // Rejects raw API keys or non-xpod_inv_v1 tokens.
    expect(buildSuperAgentControlEnv({ ...valid, invocationToken: 'sk-live-secret-key' })).toEqual({});
    expect(buildSuperAgentControlEnv({ ...valid, podUrl: 'file:///etc/passwd' })).toEqual({});
  });

  it('prepends neutral SuperAgent CLI briefing only on initial turns, not continuations', () => {
    const binding: SuperAgentControlBinding = {
      agentRole: 'superagent',
      podUrl: 'https://pod.undefineds.cn/ganlu/',
      invocationToken: 'xpod_inv_v1.abc',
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

  it('wires acp:agy SuperAgent control binding through LocalAcpRunDevice end-to-end', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'xpod-agy-superagent-'));
    tempDirs.push(dir);
    const scope = { webId: 'https://id.example/alice/profile/card#me', podIri: 'https://pod.example/alice/', deviceId: 'mac-mini' };
    const context: StoreContext = { userId: scope.webId, auth: { type: 'solid', webId: scope.webId, authorizedPodUrl: scope.podIri } };

    const capturedInputs: RunExecutionInput[] = [];
    const projectedStatuses: string[] = [];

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
          yield { type: 'text_delta', text: 'Dispatched DeepSeek builder worker and verified code gate.' };
          yield { type: 'done' };
        },
      },
      resolveContext: async () => context,
      resolveSuperAgentControl: async ({ runId, taskId, threadId }) => ({
        agentRole: 'superagent',
        podUrl: scope.podIri,
        gatewayUrl: 'https://id.example',
        invocationToken: 'xpod_inv_v1.agy-superagent-token',
        runId,
        taskId,
        threadId,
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
        requestId: 'req-agy-sa-1',
        runId: 'task/sa/2026/12/10/runs.ttl#run_agy_1',
        targetDeviceId: 'mac-mini',
        body: 'Review blueprint and dispatch builder worker',
        projection: {
          thread: 'https://pod.example/alice/.data/chat/sa/index.ttl#this',
          task: 'https://pod.example/alice/.data/tasks/index.ttl#sa',
          workspace: 'https://pod.example/alice/.data/workspaces/xpod#this',
          runner: 'acp:agy',
          createdAt: Math.floor(Date.now() / 1_000),
        },
      }, scope);

      await Promise.race([
        done,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for ACP SuperAgent completion')), 5_000)),
      ]);

      expect(capturedInputs).toHaveLength(1);
      const started = capturedInputs[0]!;
      expect(started.config.runner).toEqual({ protocol: 'acp', type: 'agy' });
      expect(started.config.agentRole).toBe('superagent');
      expect(started.localExecution?.superAgentControl).toMatchObject({
        agentRole: 'superagent',
        podUrl: scope.podIri,
        invocationToken: 'xpod_inv_v1.agy-superagent-token',
      });
      expect(started.prompt).toContain('[Xpod SuperAgent Control Context]');
      expect(started.prompt).toContain('Review blueprint and dispatch builder worker');
      expect(projectedStatuses).toContain('completed');
    } finally {
      await device.close();
    }
  });
});
