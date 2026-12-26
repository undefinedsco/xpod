import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiServer } from '../../../src/api/ApiServer';
import type { AuthContext, SolidAuthContext } from '../../../src/api/auth/AuthContext';
import { registerSwarmPeerSignalingRoutes } from '../../../src/api/handlers/SwarmPeerSignalingHandler';
import { LOCAL_WORKER_MESSAGE_PATH } from '../../../src/api/runs/LocalWorkerMessageTransport';
import {
  DEFAULT_MAX_SIGNAL_PAYLOAD_BYTES,
  SwarmPeerSignalingError,
  SwarmPeerSignalingService,
  signPeerCapability,
  verifyPeerCapability,
  type OwnerInterventionEvent,
  type SwarmPeerSignalFrame,
} from '../../../src/api/runs/SwarmPeerSignalingService';
import type { RunRecordData } from '../../../src/api/runs/store';
import type { TaskRecordData } from '../../../src/api/tasks/store';
import { createDataPlaneSecret } from '../../../src/edge/reachability/P2PDataPlaneCrypto';
import { createSwarmPeerSignalingClient } from '../../../src/edge/reachability/SwarmPeerSignalingClient';

const ALICE_WEBID = 'https://alice.example/profile/card#me';
const BOB_WEBID = 'https://bob.example/profile/card#me';

function makeRun(overrides: Partial<RunRecordData> & { id: string }): RunRecordData {
  const now = 1_700_000_000;
  return {
    thread: 'chat/default/index.ttl#thread_1',
    workspace: 'file:///tmp/ws',
    status: 'running',
    runner: 'pi:pi',
    createdAt: now,
    updatedAt: now,
    metadata: { ownerWebId: ALICE_WEBID },
    ...overrides,
  };
}

function makeTask(overrides: Partial<TaskRecordData> & { id: string }): TaskRecordData {
  const now = 1_700_000_000;
  return {
    prompt: 'test task',
    thread: 'chat/default/index.ttl#thread_1',
    workspace: 'file:///tmp/ws',
    runner: 'pi:pi',
    status: 'active',
    triggerKind: 'once',
    createdAt: now,
    updatedAt: now,
    metadata: { ownerWebId: ALICE_WEBID },
    ...overrides,
  };
}

function solidOwner(webId: string): SolidAuthContext {
  return { type: 'solid', webId };
}

function solidActor(
  webId: string,
  actor: NonNullable<SolidAuthContext['actor']>,
): SolidAuthContext {
  return {
    type: 'solid',
    webId,
    internalInvocation: true,
    actor,
  };
}

function createFakePodStores(runs: RunRecordData[], tasks: TaskRecordData[] = []) {
  const runMap = new Map(runs.map((run) => [run.id, run]));
  const taskMap = new Map(tasks.map((task) => [task.id, task]));

  const saveRun = vi.fn(async () => {
    throw new Error('saveRun must NEVER be called by signaling');
  });
  const appendRunStep = vi.fn(async () => {
    throw new Error('appendRunStep must NEVER be called by signaling');
  });
  const saveTask = vi.fn(async () => {
    throw new Error('saveTask must NEVER be called by signaling');
  });
  const createQueuedRunIfAbsent = vi.fn(async () => {
    throw new Error('createQueuedRunIfAbsent must NEVER be called by signaling');
  });

  const runStore = {
    loadRun: vi.fn(async (id: string) => {
      const found = runMap.get(id);
      if (!found) throw new Error(`Run not found: ${id}`);
      return found;
    }),
    loadCommittedRun: vi.fn(async (id: string) => {
      const found = runMap.get(id);
      if (!found) throw new Error(`Run not found: ${id}`);
      return found;
    }),
    saveRun,
    appendRunStep,
    createQueuedRunIfAbsent,
  };

  const taskStore = {
    loadTask: vi.fn(async (id: string) => {
      const found = taskMap.get(id);
      if (!found) throw new Error(`Task not found: ${id}`);
      return found;
    }),
    loadCommittedTask: vi.fn(async (id: string) => {
      const found = taskMap.get(id);
      if (!found) throw new Error(`Task not found: ${id}`);
      return found;
    }),
    saveTask,
  };

  return {
    runStore,
    taskStore,
    writeSpies: { saveRun, appendRunStep, saveTask, createQueuedRunIfAbsent },
  };
}

function createTokenAuthServer(
  service: SwarmPeerSignalingService,
  tokenMap: Map<string, AuthContext>,
) {
  const authMiddleware = {
    process: async (
      req: { headers: Record<string, string | string[] | undefined>; auth?: AuthContext },
      res: { statusCode: number; setHeader: (k: string, v: string) => void; end: (b: string) => void },
    ) => {
      const header = req.headers.authorization;
      const bearer = typeof header === 'string' && header.startsWith('Bearer ')
        ? header.slice('Bearer '.length).trim()
        : undefined;
      const auth = bearer ? tokenMap.get(bearer) : undefined;
      if (auth) {
        req.auth = auth;
        return true;
      }
      res.statusCode = 401;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'Authentication required' }));
      return false;
    },
  };

  const server = new ApiServer({
    host: '127.0.0.1',
    port: 0,
    authMiddleware: authMiddleware as never,
  });
  registerSwarmPeerSignalingRoutes(server, { service });
  return server;
}

describe('SwarmPeerSignaling', () => {
  const serversToStop: ApiServer[] = [];

  afterEach(async () => {
    while (serversToStop.length > 0) {
      const server = serversToStop.pop()!;
      await server.stop();
    }
  });

  it('completes owner ↔ worker direct signaling handshake over HTTP + SSE with capability binding and zero Pod writes', async () => {
    const parentTask = makeTask({
      id: 'index.ttl#task_parent',
      metadata: { ownerWebId: ALICE_WEBID, agentRole: 'superagent' },
    });
    const workerTask = makeTask({
      id: 'index.ttl#task_worker_1',
      metadata: {
        ownerWebId: ALICE_WEBID,
        agentRole: 'worker',
        parentTaskId: parentTask.id,
      },
    });
    const workerRun = makeRun({
      id: 'task/worker1/2026/12/25/runs.ttl#run_w1',
      task: workerTask.id,
      metadata: { ownerWebId: ALICE_WEBID, agentRole: 'worker' },
    });

    const { runStore, taskStore, writeSpies } = createFakePodStores([workerRun], [parentTask, workerTask]);
    const interventions: OwnerInterventionEvent[] = [];
    const secret = createDataPlaneSecret();

    const service = new SwarmPeerSignalingService({
      runStore,
      taskStore,
      capabilitySecret: secret,
      onOwnerIntervention: (event) => {
        interventions.push(event);
      },
    });

    const tokens = new Map<string, AuthContext>([
      ['tok-owner', solidOwner(ALICE_WEBID)],
      ['tok-worker', solidActor(ALICE_WEBID, {
        agentRole: 'worker',
        agentId: 'worker-1',
        runId: workerRun.id,
        threadId: workerRun.thread,
        taskId: workerTask.id,
      })],
    ]);

    const server = createTokenAuthServer(service, tokens);
    serversToStop.push(server);
    await server.start();
    const port = (server.getHttpServer()!.address() as { port: number }).port;
    const apiBaseUrl = `http://127.0.0.1:${port}/`;

    const ownerClient = createSwarmPeerSignalingClient({
      apiBaseUrl,
      runId: workerRun.id,
      token: 'tok-owner',
    });
    const workerClient = createSwarmPeerSignalingClient({
      apiBaseUrl,
      runId: workerRun.id,
      token: 'tok-worker',
    });

    // Owner joins and triggers onOwnerIntervention + receives fallback descriptor.
    const ownerJoin = await ownerClient.joinSession({
      peerId: 'human-web-1',
      fingerprint: 'sha-256:owner-fp-01',
    });
    expect(ownerJoin.peerRole).toBe('owner');
    expect(ownerJoin.fallback).toEqual({
      kind: 'local-worker-message',
      path: LOCAL_WORKER_MESSAGE_PATH,
    });
    expect(interventions).toHaveLength(1);
    expect(interventions[0]).toMatchObject({
      webId: ALICE_WEBID,
      runId: workerRun.id,
      taskId: workerTask.id,
      parentTaskId: parentTask.id,
      sessionId: ownerJoin.sessionId,
    });

    // Worker joins same session explicitly.
    const workerJoin = await workerClient.joinSession({
      sessionId: ownerJoin.sessionId,
      peerId: 'worker-peer-1',
      fingerprint: 'sha-256:worker-fp-01',
    });
    expect(workerJoin.peerRole).toBe('worker');
    expect(workerJoin.sessionId).toBe(ownerJoin.sessionId);
    expect(workerJoin.peers.map((p) => p.peerId).sort()).toEqual(['human-web-1', 'worker-peer-1']);

    // Verify capabilities cleanly.
    const verifiedOwner = verifyPeerCapability(ownerJoin.peerCapability, secret, {
      sessionId: ownerJoin.sessionId,
      webId: ALICE_WEBID,
      runId: workerRun.id,
      peerId: 'human-web-1',
      peerRole: 'owner',
      fingerprint: 'sha-256:owner-fp-01',
    });
    expect(verifiedOwner.valid).toBe(true);

    // Subscribe worker via SSE and verify live push delivery (< 200ms).
    const sseFrames: SwarmPeerSignalFrame[] = [];
    const abortController = new AbortController();
    const ssePromise = workerClient.subscribeSignals({
      sessionId: ownerJoin.sessionId,
      peerId: 'worker-peer-1',
      peerCapability: workerJoin.peerCapability,
      signal: abortController.signal,
      onFrame: (frame) => {
        sseFrames.push(frame);
        if (frame.type === 'ice') {
          abortController.abort();
        }
      },
    }).catch((err: unknown) => {
      if (!(err instanceof Error) || err.name !== 'AbortError') throw err;
    });

    const offerStart = Date.now();
    await ownerClient.sendSignal({
      sessionId: ownerJoin.sessionId,
      fromPeerId: 'human-web-1',
      toPeerId: 'worker-peer-1',
      type: 'offer',
      payload: { sdp: 'v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\n' },
      peerCapability: ownerJoin.peerCapability,
    });
    await ownerClient.sendSignal({
      sessionId: ownerJoin.sessionId,
      fromPeerId: 'human-web-1',
      toPeerId: 'worker-peer-1',
      type: 'ice',
      payload: { candidate: 'candidate:1 1 UDP 2130706431 198.51.100.1 50000 typ srflx' },
      peerCapability: ownerJoin.peerCapability,
    });

    await ssePromise;
    expect(Date.now() - offerStart).toBeLessThan(1000);
    expect(sseFrames.map((f) => f.type)).toEqual(['offer', 'ice']);
    expect(sseFrames[0].fromPeerId).toBe('human-web-1');
    expect(sseFrames[0].fromRole).toBe('owner');

    // Worker sends answer + endpoint via polling.
    await workerClient.sendSignal({
      sessionId: ownerJoin.sessionId,
      fromPeerId: 'worker-peer-1',
      toPeerId: 'human-web-1',
      type: 'answer',
      payload: { sdp: 'v=0\r\no=- 456 2 IN IP4 127.0.0.1\r\n' },
      peerCapability: workerJoin.peerCapability,
    });
    await workerClient.sendSignal({
      sessionId: ownerJoin.sessionId,
      fromPeerId: 'worker-peer-1',
      toPeerId: 'human-web-1',
      type: 'endpoint',
      payload: { host: '192.0.2.10', port: 44123, proto: 'noise-tcp' },
      peerCapability: workerJoin.peerCapability,
    });

    const ownerDrained = await ownerClient.drainSignals({
      sessionId: ownerJoin.sessionId,
      peerId: 'human-web-1',
      peerCapability: ownerJoin.peerCapability,
    });
    expect(ownerDrained.signals.map((f) => f.type)).toEqual(['answer', 'endpoint']);
    expect(ownerDrained.fallback.kind).toBe('local-worker-message');

    // Owner leaves -> worker receives bye.
    const leaveRes = await ownerClient.leaveSession({
      sessionId: ownerJoin.sessionId,
      peerId: 'human-web-1',
      peerCapability: ownerJoin.peerCapability,
    });
    expect(leaveRes.closed).toBe(false);
    expect(leaveRes.notifiedPeers).toEqual(['worker-peer-1']);

    const workerDrained = await workerClient.drainSignals({
      sessionId: ownerJoin.sessionId,
      peerId: 'worker-peer-1',
      after: ownerDrained.nextCursor,
      peerCapability: workerJoin.peerCapability,
    });
    expect(workerDrained.signals.some((f) => f.type === 'bye' && f.fromPeerId === 'human-web-1')).toBe(true);

    // Worker leaves -> session closed cleanly.
    const finalLeave = await workerClient.leaveSession({
      sessionId: ownerJoin.sessionId,
      peerId: 'worker-peer-1',
      peerCapability: workerJoin.peerCapability,
    });
    expect(finalLeave.closed).toBe(true);
    expect(service.activeSessionCount).toBe(0);

    // Strictly ZERO Pod writes occurred.
    expect(writeSpies.saveRun).not.toHaveBeenCalled();
    expect(writeSpies.appendRunStep).not.toHaveBeenCalled();
    expect(writeSpies.saveTask).not.toHaveBeenCalled();
    expect(writeSpies.createQueuedRunIfAbsent).not.toHaveBeenCalled();
  });

  it('rejects tampered, expired, wrong-fingerprint, wrong-run, and wrong-secret capabilities', () => {
    const secret = createDataPlaneSecret();
    const otherSecret = createDataPlaneSecret();
    const nowMs = 1_700_000_000_000;

    const token = signPeerCapability(
      {
        sessionId: 'sp2p_1',
        webId: ALICE_WEBID,
        runId: 'run_1',
        peerId: 'peer_1',
        peerRole: 'worker',
        fingerprint: 'sha-256:aaa',
        expiresAt: nowMs + 60_000,
      },
      secret,
    );

    expect(verifyPeerCapability(token, secret, {
      sessionId: 'sp2p_1',
      webId: ALICE_WEBID,
      runId: 'run_1',
      peerId: 'peer_1',
      peerRole: 'worker',
      fingerprint: 'sha-256:aaa',
      nowMs,
    }).valid).toBe(true);

    // Tampered token.
    const [payload, sig] = token.split('.');
    const tampered = `${payload}.${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`;
    expect(verifyPeerCapability(tampered, secret, { nowMs })).toEqual({
      valid: false,
      reason: 'invalid_signature',
    });

    // Non-canonical trailing padding bit (decodes to the same 32 bytes under base64url).
    const base64UrlAlphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const lastIdx = base64UrlAlphabet.indexOf(sig.at(-1)!);
    expect(lastIdx).toBeGreaterThanOrEqual(0);
    const flippedPaddingBit = `${payload}.${sig.slice(0, -1)}${base64UrlAlphabet[lastIdx ^ 1]}`;
    expect(verifyPeerCapability(flippedPaddingBit, secret, { nowMs })).toEqual({
      valid: false,
      reason: 'invalid_signature',
    });

    // Wrong secret.
    expect(verifyPeerCapability(token, otherSecret, { nowMs })).toEqual({
      valid: false,
      reason: 'invalid_signature',
    });

    // Expired token.
    expect(verifyPeerCapability(token, secret, { nowMs: nowMs + 60_001 })).toEqual({
      valid: false,
      reason: 'expired',
    });

    // Wrong fingerprint.
    expect(verifyPeerCapability(token, secret, {
      fingerprint: 'sha-256:bbb',
      nowMs,
    })).toEqual({
      valid: false,
      reason: 'fingerprint_mismatch',
    });

    // Wrong runId.
    expect(verifyPeerCapability(token, secret, {
      runId: 'run_other',
      nowMs,
    })).toEqual({
      valid: false,
      reason: 'run_mismatch',
    });

    // Wrong role.
    expect(verifyPeerCapability(token, secret, {
      peerRole: 'owner',
      nowMs,
    })).toEqual({
      valid: false,
      reason: 'role_mismatch',
    });
  });

  it('admits sibling_worker and ancestor superagent, and fails closed (403/409) for unrelated, cross-owner, and terminal runs', async () => {
    const rootTask = makeTask({
      id: 'index.ttl#task_root',
      metadata: { ownerWebId: ALICE_WEBID, agentRole: 'superagent' },
    });
    const parentTask = makeTask({
      id: 'index.ttl#task_parent',
      metadata: { ownerWebId: ALICE_WEBID, agentRole: 'superagent', parentTaskId: rootTask.id },
    });
    const taskA = makeTask({
      id: 'index.ttl#task_a',
      metadata: { ownerWebId: ALICE_WEBID, agentRole: 'worker', parentTaskId: parentTask.id },
    });
    const taskB = makeTask({
      id: 'index.ttl#task_b',
      metadata: { ownerWebId: ALICE_WEBID, agentRole: 'worker', parentTaskId: parentTask.id },
    });
    const taskOtherParent = makeTask({
      id: 'index.ttl#task_other',
      metadata: { ownerWebId: ALICE_WEBID, agentRole: 'worker', parentTaskId: 'index.ttl#task_different_parent' },
    });

    const runA = makeRun({ id: 'task/a/2026/12/25/runs.ttl#run_a', task: taskA.id });
    const runB = makeRun({ id: 'task/b/2026/12/25/runs.ttl#run_b', task: taskB.id });
    const runOther = makeRun({ id: 'task/o/2026/12/25/runs.ttl#run_other', task: taskOtherParent.id });
    const runByCausalRootA = makeRun({
      id: 'task/ca/2026/12/25/runs.ttl#run_ca',
      metadata: {
        ownerWebId: ALICE_WEBID,
        causalChain: {
          rootTriggerId: 'trig_swarm_42',
          hopCount: 1,
          maxHops: 6,
          visitedAgents: ['super', 'workerA'],
        },
      },
    });
    const runByCausalRootB = makeRun({
      id: 'task/cb/2026/12/25/runs.ttl#run_cb',
      metadata: {
        ownerWebId: ALICE_WEBID,
        causalChain: {
          rootTriggerId: 'trig_swarm_42',
          hopCount: 1,
          maxHops: 6,
          visitedAgents: ['super', 'workerB'],
        },
      },
    });
    const terminalRun = makeRun({
      id: 'task/done/2026/12/25/runs.ttl#run_done',
      task: taskA.id,
      status: 'completed',
    });

    const { runStore, taskStore, writeSpies } = createFakePodStores(
      [runA, runB, runOther, runByCausalRootA, runByCausalRootB, terminalRun],
      [rootTask, parentTask, taskA, taskB, taskOtherParent],
    );
    const service = new SwarmPeerSignalingService({ runStore, taskStore });

    // Worker A joins its own run.
    const joinA = await service.joinSession({
      runId: runA.id,
      peerId: 'worker-a',
      auth: solidActor(ALICE_WEBID, {
        agentRole: 'worker',
        agentId: 'a',
        runId: runA.id,
        threadId: runA.thread,
        taskId: taskA.id,
      }),
    });
    expect(joinA.peerRole).toBe('worker');

    // Sibling Worker B (same parentTaskId) joins the same session implicitly!
    const joinB = await service.joinSession({
      runId: runA.id,
      peerId: 'worker-b',
      auth: solidActor(ALICE_WEBID, {
        agentRole: 'worker',
        agentId: 'b',
        runId: runB.id,
        threadId: runB.thread,
        taskId: taskB.id,
      }),
    });
    expect(joinB.peerRole).toBe('sibling_worker');
    expect(joinB.sessionId).toBe(joinA.sessionId);

    // Ancestor SuperAgent (grandparent task) is admitted as 'superagent'.
    const joinRoot = await service.joinSession({
      runId: runA.id,
      peerId: 'super-root',
      auth: solidActor(ALICE_WEBID, {
        agentRole: 'superagent',
        agentId: 'root',
        runId: 'run_root',
        threadId: 't_root',
        taskId: rootTask.id,
      }),
    });
    expect(joinRoot.peerRole).toBe('superagent');

    // Sibling via causalChain.rootTriggerId succeeds.
    const joinCausal = await service.joinSession({
      runId: runByCausalRootA.id,
      peerId: 'worker-cb',
      auth: solidActor(ALICE_WEBID, {
        agentRole: 'worker',
        agentId: 'cb',
        runId: runByCausalRootB.id,
        threadId: runByCausalRootB.thread,
      }),
    });
    expect(joinCausal.peerRole).toBe('sibling_worker');

    // Unrelated worker (different parentTaskId) -> 403.
    await expect(service.joinSession({
      runId: runA.id,
      peerId: 'worker-other',
      auth: solidActor(ALICE_WEBID, {
        agentRole: 'worker',
        agentId: 'other',
        runId: runOther.id,
        threadId: runOther.thread,
        taskId: taskOtherParent.id,
      }),
    })).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    // Unrelated superagent -> 403.
    await expect(service.joinSession({
      runId: runA.id,
      peerId: 'super-unrelated',
      auth: solidActor(ALICE_WEBID, {
        agentRole: 'superagent',
        agentId: 'unrelated',
        runId: 'run_unrelated',
        threadId: 't_unrelated',
        taskId: 'index.ttl#task_unrelated_parent',
      }),
    })).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    // Cross-owner caller -> 403.
    await expect(service.joinSession({
      runId: runA.id,
      peerId: 'bob-peer',
      auth: solidOwner(BOB_WEBID),
    })).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    // Non-Solid auth -> 403.
    await expect(service.joinSession({
      runId: runA.id,
      peerId: 'node-peer',
      auth: { type: 'node', nodeId: 'node-1' },
    })).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    // Internal invocation without actor -> 403.
    await expect(service.joinSession({
      runId: runA.id,
      peerId: 'anon-internal',
      auth: { type: 'solid', webId: ALICE_WEBID, internalInvocation: true },
    })).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    // Terminal run -> 409.
    await expect(service.joinSession({
      runId: terminalRun.id,
      peerId: 'owner-late',
      auth: solidOwner(ALICE_WEBID),
    })).rejects.toMatchObject({ status: 409, code: 'RUN_TERMINAL' });

    // Missing run -> 404.
    await expect(service.joinSession({
      runId: 'task/missing/2026/12/25/runs.ttl#nope',
      peerId: 'owner-missing',
      auth: solidOwner(ALICE_WEBID),
    })).rejects.toMatchObject({ status: 404, code: 'RUN_NOT_FOUND' });

    // Zero Pod writes.
    expect(writeSpies.saveRun).not.toHaveBeenCalled();
    expect(writeSpies.appendRunStep).not.toHaveBeenCalled();
    expect(writeSpies.saveTask).not.toHaveBeenCalled();
  });

  it('enforces bounded payload (>16 KiB), queue overflow, max active sessions, and TTL / run-termination eviction', async () => {
    let nowMs = 1_700_000_000_000;
    const run1 = makeRun({ id: 'run_1' });
    const run2 = makeRun({ id: 'run_2' });
    const run3 = makeRun({ id: 'run_3' });
    const { runStore, taskStore } = createFakePodStores([run1, run2, run3]);

    const service = new SwarmPeerSignalingService({
      runStore,
      taskStore,
      now: () => new Date(nowMs),
      maxPayloadBytes: DEFAULT_MAX_SIGNAL_PAYLOAD_BYTES,
      maxBufferedSignalsPerPeer: 2,
      maxActiveSessions: 2,
      sessionTtlMs: 10_000,
    });

    const ownerAuth = solidOwner(ALICE_WEBID);
    const workerAuth = solidActor(ALICE_WEBID, {
      agentRole: 'worker',
      agentId: 'w1',
      runId: run1.id,
      threadId: run1.thread,
    });

    const ownerJoin = await service.joinSession({ runId: run1.id, peerId: 'p-owner', auth: ownerAuth });
    const workerJoin = await service.joinSession({ runId: run1.id, peerId: 'p-worker', auth: workerAuth });

    // Payload > 16 KiB rejected with 413.
    const hugePayload = { data: 'x'.repeat(DEFAULT_MAX_SIGNAL_PAYLOAD_BYTES + 1) };
    expect(() => service.sendSignal({
      runId: run1.id,
      sessionId: ownerJoin.sessionId,
      fromPeerId: 'p-owner',
      toPeerId: 'p-worker',
      type: 'offer',
      payload: hugePayload,
      peerCapability: ownerJoin.peerCapability,
    })).toThrow(SwarmPeerSignalingError);
    try {
      service.sendSignal({
        runId: run1.id,
        sessionId: ownerJoin.sessionId,
        fromPeerId: 'p-owner',
        toPeerId: 'p-worker',
        type: 'offer',
        payload: hugePayload,
        peerCapability: ownerJoin.peerCapability,
      });
    } catch (error) {
      expect(error).toMatchObject({ status: 413, code: 'SIGNAL_PAYLOAD_TOO_LARGE' });
    }

    // Queue overflow after 2 buffered frames -> 429.
    service.sendSignal({
      runId: run1.id,
      sessionId: ownerJoin.sessionId,
      fromPeerId: 'p-owner',
      toPeerId: 'p-worker',
      type: 'ice',
      payload: { idx: 1 },
      peerCapability: ownerJoin.peerCapability,
    });
    service.sendSignal({
      runId: run1.id,
      sessionId: ownerJoin.sessionId,
      fromPeerId: 'p-owner',
      toPeerId: 'p-worker',
      type: 'ice',
      payload: { idx: 2 },
      peerCapability: ownerJoin.peerCapability,
    });
    expect(() => service.sendSignal({
      runId: run1.id,
      sessionId: ownerJoin.sessionId,
      fromPeerId: 'p-owner',
      toPeerId: 'p-worker',
      type: 'ice',
      payload: { idx: 3 },
      peerCapability: ownerJoin.peerCapability,
    })).toThrow(expect.objectContaining({ status: 429, code: 'SIGNAL_QUEUE_OVERFLOW' }));

    // Draining frees inbox capacity.
    const drained = service.drainSignals({
      runId: run1.id,
      sessionId: ownerJoin.sessionId,
      peerId: 'p-worker',
      peerCapability: workerJoin.peerCapability,
    });
    expect(drained.signals).toHaveLength(2);

    // Max active sessions limit (2).
    await service.joinSession({ runId: run2.id, peerId: 'p-owner-2', auth: ownerAuth });
    await expect(service.joinSession({ runId: run3.id, peerId: 'p-owner-3', auth: ownerAuth }))
      .rejects.toMatchObject({ status: 429, code: 'SESSION_LIMIT_EXCEEDED' });

    // Run termination auto-evicts session for run2, freeing slot.
    expect(service.evictSessionsForRun(run2.id)).toBe(1);
    await service.joinSession({ runId: run3.id, peerId: 'p-owner-3', auth: ownerAuth });
    expect(service.activeSessionCount).toBe(2);

    // Advance clock past TTL -> sessions expire & return 410 / evict cleanly.
    nowMs += 10_001;
    expect(() => service.sendSignal({
      runId: run1.id,
      sessionId: ownerJoin.sessionId,
      fromPeerId: 'p-owner',
      toPeerId: 'p-worker',
      type: 'bye',
      payload: {},
      peerCapability: ownerJoin.peerCapability,
    })).toThrow(expect.objectContaining({ status: 404 }));
    expect(service.activeSessionCount).toBe(0);
  });
});
