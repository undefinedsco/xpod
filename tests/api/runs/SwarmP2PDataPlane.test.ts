import { createConnection, createServer, type Server } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiServer } from '../../../src/api/ApiServer';
import type { AuthContext, SolidAuthContext } from '../../../src/api/auth/AuthContext';
import { registerSwarmPeerSignalingRoutes } from '../../../src/api/handlers/SwarmPeerSignalingHandler';
import { LOCAL_WORKER_MESSAGE_PATH } from '../../../src/api/runs/LocalWorkerMessageTransport';
import { RunLiveStepBuffer } from '../../../src/api/runs/RunLiveStepBuffer';
import { SwarmP2PWorkerBridge } from '../../../src/api/runs/SwarmP2PWorkerBridge';
import {
  SwarmPeerSignalingService,
  signPeerCapability,
} from '../../../src/api/runs/SwarmPeerSignalingService';
import type { RunRecordData, RunStepRecordData } from '../../../src/api/runs/store';
import type { TaskRecordData } from '../../../src/api/tasks/store';
import { createDataPlaneSecret, P2PDataPlaneSecurityError } from '../../../src/edge/reachability/P2PDataPlaneCrypto';
import {
  connectSwarmP2PPeer,
  createSwarmPeerIdentity,
  DEFAULT_SWARM_P2P_MAX_FRAME_BYTES,
  extractEndpointFromSignal,
  SwarmP2PProtocolError,
  type SwarmP2PEndpoint,
  type SwarmP2PMessageEnvelope,
} from '../../../src/edge/reachability/SwarmP2PDataPlane';
import { createSwarmPeerSignalingClient } from '../../../src/edge/reachability/SwarmPeerSignalingClient';

const ALICE_WEBID = 'https://alice.example/profile/card#me';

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

function makeStep(runId: string, index: number, text: string): RunStepRecordData {
  return {
    id: `step_delta_${index}`,
    runId,
    run: runId,
    type: 'text_delta',
    message: text,
    createdAt: 1_700_000_000 + index,
    data: { liveBufferOnly: true, index },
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
    throw new Error('saveRun must NEVER be called during P2P data-plane traffic');
  });
  const addRunStep = vi.fn(async () => {
    throw new Error('addRunStep must NEVER be called during P2P data-plane traffic');
  });
  const appendRunStep = vi.fn(async () => {
    throw new Error('appendRunStep must NEVER be called during P2P data-plane traffic');
  });
  const saveTask = vi.fn(async () => {
    throw new Error('saveTask must NEVER be called during P2P data-plane traffic');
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
    addRunStep,
    appendRunStep,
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
    writeSpies: { saveRun, addRunStep, appendRunStep, saveTask },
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

async function waitFor<T>(predicate: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 4_000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

async function getClosedLoopbackPort(): Promise<number> {
  const server: Server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return addr.port;
}

describe('SwarmP2PDataPlane E2E & Security', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('streams 50 live RunLiveStepBuffer deltas & steers owner↔worker directly over encrypted TCP with 0 Pod writes and 0 signaling relay', async () => {
    const parentTask = makeTask({
      id: 'index.ttl#task_parent',
      metadata: { ownerWebId: ALICE_WEBID, agentRole: 'superagent' },
    });
    const workerTask = makeTask({
      id: 'index.ttl#task_worker_1',
      metadata: { ownerWebId: ALICE_WEBID, agentRole: 'worker', parentTaskId: parentTask.id },
    });
    const workerRun = makeRun({
      id: 'task/worker1/2026/12/25/runs.ttl#run_w1',
      task: workerTask.id,
      metadata: { ownerWebId: ALICE_WEBID, agentRole: 'worker' },
    });

    const { runStore, taskStore, writeSpies } = createFakePodStores([workerRun], [parentTask, workerTask]);
    const secret = createDataPlaneSecret();
    const service = new SwarmPeerSignalingService({ runStore, taskStore, capabilitySecret: secret });
    const sendSignalSpy = vi.spyOn(service, 'sendSignal');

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
    await server.start();
    cleanups.push(() => server.stop());
    const apiPort = (server.getHttpServer()!.address() as { port: number }).port;
    expect(apiPort).not.toBe(3000);
    const apiBaseUrl = `http://127.0.0.1:${apiPort}/`;

    const liveStepBuffer = new RunLiveStepBuffer();
    const receivedSteers: SwarmP2PMessageEnvelope[] = [];
    const ownerConnected = vi.fn();

    const workerSignaling = createSwarmPeerSignalingClient({ apiBaseUrl, runId: workerRun.id, token: 'tok-worker' });
    const ownerSignaling = createSwarmPeerSignalingClient({ apiBaseUrl, runId: workerRun.id, token: 'tok-owner' });

    const workerBridge = new SwarmP2PWorkerBridge({
      runId: workerRun.id,
      peerId: 'worker-1',
      parentTaskId: parentTask.id,
      ownedPaths: ['src/feature/**'],
      signaling: workerSignaling,
      verifyPeerCapability: (token, expected) => service.verifyPeerCapability(token, expected),
      liveStepBuffer,
      onSteer: (msg) => {
        receivedSteers.push(msg);
      },
      onPeerConnected: ownerConnected,
    });
    cleanups.push(() => workerBridge.stop());

    const { session: workerSession, endpoint: workerEndpoint } = await workerBridge.start();
    expect(workerEndpoint.port).not.toBe(3000);

    // Owner joins signaling session with its own ephemeral X25519 identity.
    const ownerIdentity = createSwarmPeerIdentity();
    const ownerSession = await ownerSignaling.joinSession({
      sessionId: workerSession.sessionId,
      peerId: 'owner-ui-1',
      fingerprint: ownerIdentity.fingerprint,
      publicKey: ownerIdentity.publicKey,
    });

    // Owner sends lightweight signaling `offer` → Worker replies with `answer` containing direct TCP endpoint.
    await ownerSignaling.sendSignal({
      sessionId: ownerSession.sessionId,
      fromPeerId: ownerSession.peerId,
      toPeerId: 'worker-1',
      type: 'offer',
      payload: {
        peerId: ownerSession.peerId,
        peerRole: 'owner',
        fingerprint: ownerIdentity.fingerprint,
        publicKey: ownerIdentity.publicKey,
      },
      peerCapability: ownerSession.peerCapability,
    });

    const answerFrame = await waitFor(async () => {
      const drained = await ownerSignaling.drainSignals({
        sessionId: ownerSession.sessionId,
        peerId: ownerSession.peerId,
        peerCapability: ownerSession.peerCapability,
      });
      return drained.signals.find((s) => s.type === 'answer' || s.type === 'endpoint');
    }, 3_000, 'worker endpoint signal');
    const discoveredEndpoint = extractEndpointFromSignal(answerFrame);
    expect(discoveredEndpoint).toEqual(workerEndpoint);

    // Connect directly over encrypted TCP P2P (AES-256-GCM + X25519 + HMAC capability verification).
    const ownerConnResult = await connectSwarmP2PPeer({
      session: ownerSession,
      endpoint: discoveredEndpoint!,
      identity: ownerIdentity,
      expectedRemotePeerId: 'worker-1',
      expectedRemoteFingerprint: workerEndpoint.fingerprint,
    });
    expect(ownerConnResult.transport).toBe('direct');
    if (ownerConnResult.transport !== 'direct') {
      throw new Error('Expected direct TCP transport');
    }
    cleanups.push(() => ownerConnResult.close());

    const receivedDeltas: SwarmP2PMessageEnvelope[] = [];
    ownerConnResult.connection.onMessage((msg) => {
      if (msg.type === 'stream_delta') {
        receivedDeltas.push(msg);
      }
    });

    await waitFor(() => ownerConnected.mock.calls.length > 0, 2_000, 'worker handshake completion');

    // Record signaling call count right after handshake completes — MUST NOT grow during data plane traffic!
    const signalingCallsAfterHandshake = sendSignalSpy.mock.calls.length;
    const totalDeltas = 50;

    liveStepBuffer.start(workerRun.id, { ownerId: ALICE_WEBID });
    const startMs = Date.now();
    for (let i = 0; i < totalDeltas; i += 1) {
      liveStepBuffer.append(workerRun.id, makeStep(workerRun.id, i, `chunk-${i}`), ALICE_WEBID);
    }

    await waitFor(() => receivedDeltas.length === totalDeltas, 4_000, '50 streamed deltas over P2P');
    const elapsedMs = Date.now() - startMs;

    expect(receivedDeltas).toHaveLength(totalDeltas);
    expect(receivedDeltas.map((d) => (d.payload as RunStepRecordData).message)).toEqual(
      Array.from({ length: totalDeltas }, (_, i) => `chunk-${i}`),
    );
    expect(workerBridge.stats.streamDeltasSent).toBe(totalDeltas);

    // Real-time human steer message back to Worker over the same encrypted direct TCP connection.
    const steerSent = await ownerConnResult.send(
      'steer',
      { action: 'focus', instruction: 'Prioritize edge-case unit tests' },
      { ownedPaths: ['src/feature/**'] },
    );
    expect(steerSent).toBe(true);
    await waitFor(() => receivedSteers.length === 1, 2_000, 'steer frame on worker');
    expect(receivedSteers[0].fromPeerId).toBe('owner-ui-1');
    expect(receivedSteers[0].fromRole).toBe('owner');
    expect(receivedSteers[0].ownedPaths).toEqual(['src/feature/**']);
    expect(receivedSteers[0].payload).toEqual({
      action: 'focus',
      instruction: 'Prioritize edge-case unit tests',
    });

    // Enforce bounded frame limit (64 KiB).
    expect(() =>
      ownerConnResult.connection.send('steer', { huge: 'x'.repeat(DEFAULT_SWARM_P2P_MAX_FRAME_BYTES + 1024) }),
    ).toThrow(SwarmP2PProtocolError);

    // ZERO Pod writes and ZERO data frames sent through Xpod signaling!
    expect(writeSpies.saveRun).not.toHaveBeenCalled();
    expect(writeSpies.addRunStep).not.toHaveBeenCalled();
    expect(writeSpies.appendRunStep).not.toHaveBeenCalled();
    expect(writeSpies.saveTask).not.toHaveBeenCalled();
    expect(sendSignalSpy.mock.calls.length).toBe(signalingCallsAfterHandshake);
    expect(ownerConnResult.connection.stats.bytesReceived).toBeGreaterThan(0);
    expect(ownerConnResult.connection.stats.bytesSent).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(2_000);

    // Verify clean unsubscribe stops forwarding after bridge stop.
    await workerBridge.stop();
    liveStepBuffer.append(workerRun.id, makeStep(workerRun.id, 99, 'after-stop'), ALICE_WEBID);
    expect(workerBridge.stats.streamDeltasSent).toBe(totalDeltas);
  });

  it('enforces direct sibling_worker↔sibling_worker P2P collaboration and rejects unrelated/forged/expired/wrong-fingerprint peers fail-closed', async () => {
    const parentTaskA = makeTask({
      id: 'index.ttl#task_parent_a',
      metadata: { ownerWebId: ALICE_WEBID, agentRole: 'superagent' },
    });
    const parentTaskOther = makeTask({
      id: 'index.ttl#task_parent_other',
      metadata: { ownerWebId: ALICE_WEBID, agentRole: 'superagent' },
    });
    const taskA = makeTask({
      id: 'index.ttl#task_wa',
      metadata: { ownerWebId: ALICE_WEBID, agentRole: 'worker', parentTaskId: parentTaskA.id },
    });
    const taskB = makeTask({
      id: 'index.ttl#task_wb',
      metadata: { ownerWebId: ALICE_WEBID, agentRole: 'worker', parentTaskId: parentTaskA.id },
    });
    const taskUnrelated = makeTask({
      id: 'index.ttl#task_wc',
      metadata: { ownerWebId: ALICE_WEBID, agentRole: 'worker', parentTaskId: parentTaskOther.id },
    });
    const runA = makeRun({ id: 'task/wa/runs.ttl#run_a', task: taskA.id });
    const runB = makeRun({ id: 'task/wb/runs.ttl#run_b', task: taskB.id });
    const runUnrelated = makeRun({ id: 'task/wc/runs.ttl#run_c', task: taskUnrelated.id });

    const { runStore, taskStore, writeSpies } = createFakePodStores(
      [runA, runB, runUnrelated],
      [parentTaskA, parentTaskOther, taskA, taskB, taskUnrelated],
    );
    const secret = createDataPlaneSecret();
    const service = new SwarmPeerSignalingService({ runStore, taskStore, capabilitySecret: secret });
    const sendSignalSpy = vi.spyOn(service, 'sendSignal');

    const tokens = new Map<string, AuthContext>([
      ['tok-wa', solidActor(ALICE_WEBID, {
        agentRole: 'worker',
        agentId: 'worker-a',
        runId: runA.id,
        threadId: runA.thread,
        taskId: taskA.id,
      })],
      ['tok-wb', solidActor(ALICE_WEBID, {
        agentRole: 'worker',
        agentId: 'worker-b',
        runId: runB.id,
        threadId: runB.thread,
        taskId: taskB.id,
      })],
      ['tok-wc', solidActor(ALICE_WEBID, {
        agentRole: 'worker',
        agentId: 'worker-c',
        runId: runUnrelated.id,
        threadId: runUnrelated.thread,
        taskId: taskUnrelated.id,
      })],
    ]);

    const server = createTokenAuthServer(service, tokens);
    await server.start();
    cleanups.push(() => server.stop());
    const apiPort = (server.getHttpServer()!.address() as { port: number }).port;
    const apiBaseUrl = `http://127.0.0.1:${apiPort}/`;

    const receivedOnB: SwarmP2PMessageEnvelope[] = [];
    const receivedOnA: SwarmP2PMessageEnvelope[] = [];

    const bridgeB = new SwarmP2PWorkerBridge({
      runId: runB.id,
      peerId: 'worker-b',
      parentTaskId: parentTaskA.id,
      ownedPaths: ['src/b/**'],
      signaling: createSwarmPeerSignalingClient({ apiBaseUrl, runId: runB.id, token: 'tok-wb' }),
      verifyPeerCapability: (token, expected) => service.verifyPeerCapability(token, expected),
      onSiblingSync: (msg) => {
        receivedOnB.push(msg);
      },
    });
    cleanups.push(() => bridgeB.stop());
    const { session: sessionB, endpoint: endpointB } = await bridgeB.start();

    // Unrelated worker-c (different parentTaskId) MUST be rejected at signaling (403).
    const unrelatedSignaling = createSwarmPeerSignalingClient({ apiBaseUrl, runId: runB.id, token: 'tok-wc' });
    await expect(unrelatedSignaling.joinSession({
      sessionId: sessionB.sessionId,
      peerId: 'worker-c',
      fingerprint: createSwarmPeerIdentity().fingerprint,
    })).rejects.toThrow(/403/);

    // Sibling worker-a (same parentTaskId) joins worker-b's signaling session.
    const workerAIdentity = createSwarmPeerIdentity();
    const workerASignalingOnB = createSwarmPeerSignalingClient({ apiBaseUrl, runId: runB.id, token: 'tok-wa' });
    const siblingSessionA = await workerASignalingOnB.joinSession({
      sessionId: sessionB.sessionId,
      peerId: 'worker-a',
      fingerprint: workerAIdentity.fingerprint,
      publicKey: workerAIdentity.publicKey,
    });
    expect(siblingSessionA.peerRole).toBe('sibling_worker');

    // worker-a discovers worker-b's endpoint via signaling offer/answer.
    await workerASignalingOnB.sendSignal({
      sessionId: sessionB.sessionId,
      fromPeerId: 'worker-a',
      toPeerId: 'worker-b',
      type: 'offer',
      payload: {
        peerId: 'worker-a',
        peerRole: 'sibling_worker',
        fingerprint: workerAIdentity.fingerprint,
        publicKey: workerAIdentity.publicKey,
      },
      peerCapability: siblingSessionA.peerCapability,
    });

    const siblingAnswerFrame = await waitFor(async () => {
      const drained = await workerASignalingOnB.drainSignals({
        sessionId: sessionB.sessionId,
        peerId: 'worker-a',
        peerCapability: siblingSessionA.peerCapability,
      });
      return drained.signals.find((s) => s.type === 'answer' || s.type === 'endpoint');
    }, 3_000, 'worker-b answer signal');
    const discoveredEndpointB = extractEndpointFromSignal(siblingAnswerFrame);
    expect(discoveredEndpointB).toEqual(endpointB);

    const signalCountBeforeData = sendSignalSpy.mock.calls.length;

    const connAtoB = await connectSwarmP2PPeer({
      session: siblingSessionA,
      endpoint: discoveredEndpointB!,
      identity: workerAIdentity,
      expectedRemotePeerId: 'worker-b',
      expectedRemoteFingerprint: discoveredEndpointB!.fingerprint,
    });
    expect(connAtoB.transport).toBe('direct');
    if (connAtoB.transport !== 'direct') throw new Error('Expected direct transport');
    cleanups.push(() => connAtoB.close());

    connAtoB.connection.onMessage((msg) => {
      if (msg.type === 'sibling_sync') receivedOnA.push(msg);
    });

    // Bidirectional encrypted sibling_sync messages with zero signaling relay.
    await connAtoB.send(
      'sibling_sync',
      { kind: 'contract_ready', schemaDigest: 'sha256:abc123' },
      { parentTaskId: parentTaskA.id, refId: 'contract-v1' },
    );
    await waitFor(() => receivedOnB.length === 1, 2_000, 'sibling_sync on worker-b');
    expect(receivedOnB[0].fromPeerId).toBe('worker-a');
    expect(receivedOnB[0].fromRole).toBe('sibling_worker');
    expect(receivedOnB[0].payload).toEqual({ kind: 'contract_ready', schemaDigest: 'sha256:abc123' });

    // Sibling worker CANNOT send `steer` (read-only coordination only).
    expect(() =>
      connAtoB.connection.send('steer', { instruction: 'take over plan' }),
    ).toThrow(SwarmP2PProtocolError);

    // Worker-b replies directly over the encrypted P2P connection.
    const replied = bridgeB.sendSiblingSync('worker-a', { kind: 'ack_contract', ready: true }, { refId: 'contract-v1' });
    expect(replied).toBe(true);
    await waitFor(() => receivedOnA.length === 1, 2_000, 'sibling_sync reply on worker-a');
    expect(receivedOnA[0].fromPeerId).toBe('worker-b');
    expect(receivedOnA[0].payload).toEqual({ kind: 'ack_contract', ready: true });

    // Zero signaling relay during sibling P2P exchange and zero Pod writes.
    expect(sendSignalSpy.mock.calls.length).toBe(signalCountBeforeData);
    expect(writeSpies.saveRun).not.toHaveBeenCalled();
    expect(writeSpies.addRunStep).not.toHaveBeenCalled();
    expect(writeSpies.saveTask).not.toHaveBeenCalled();

    // FAIL-CLOSED handshake attacks against worker-b's TCP port:
    const attackerIdentity = createSwarmPeerIdentity();

    // 1. Forged capability (signed with wrong secret)
    const forgedCap = signPeerCapability(
      {
        sessionId: sessionB.sessionId,
        webId: ALICE_WEBID,
        runId: runB.id,
        peerId: 'attacker-1',
        peerRole: 'sibling_worker',
        fingerprint: attackerIdentity.fingerprint,
        expiresAt: Date.now() + 60_000,
      },
      createDataPlaneSecret(),
    );
    await expect(connectSwarmP2PPeer({
      session: { ...siblingSessionA, peerId: 'attacker-1', peerCapability: forgedCap },
      endpoint: endpointB,
      identity: attackerIdentity,
    })).rejects.toThrow(P2PDataPlaneSecurityError);

    // 2. Expired capability
    const expiredCap = signPeerCapability(
      {
        sessionId: sessionB.sessionId,
        webId: ALICE_WEBID,
        runId: runB.id,
        peerId: 'attacker-2',
        peerRole: 'sibling_worker',
        fingerprint: attackerIdentity.fingerprint,
        expiresAt: Date.now() - 1_000,
      },
      secret,
    );
    await expect(connectSwarmP2PPeer({
      session: { ...siblingSessionA, peerId: 'attacker-2', peerCapability: expiredCap },
      endpoint: endpointB,
      identity: attackerIdentity,
    })).rejects.toThrow(P2PDataPlaneSecurityError);

    // 3. Mismatched fingerprint (attacker tries to reuse worker-a's valid capability with attacker's key)
    await expect(connectSwarmP2PPeer({
      session: siblingSessionA,
      endpoint: endpointB,
      identity: attackerIdentity,
    })).rejects.toThrow(P2PDataPlaneSecurityError);

    // 4. Wrong-run capability
    const wrongRunCap = signPeerCapability(
      {
        sessionId: sessionB.sessionId,
        webId: ALICE_WEBID,
        runId: runUnrelated.id,
        peerId: 'attacker-3',
        peerRole: 'sibling_worker',
        fingerprint: attackerIdentity.fingerprint,
        expiresAt: Date.now() + 60_000,
      },
      secret,
    );
    await expect(connectSwarmP2PPeer({
      session: { ...siblingSessionA, peerId: 'attacker-3', runId: runUnrelated.id, peerCapability: wrongRunCap },
      endpoint: endpointB,
      identity: attackerIdentity,
    })).rejects.toThrow(P2PDataPlaneSecurityError);

    // 5. Unsealed plaintext frame sent before hello is immediately rejected
    const rawRejected = await new Promise<boolean>((resolve) => {
      const sock = createConnection({ host: endpointB.host, port: endpointB.port }, () => {
        sock.write(`${JSON.stringify({ type: 'steer', payload: 'pwn' })}\n`);
      });
      let data = '';
      sock.on('data', (chunk) => {
        data += chunk.toString('utf8');
      });
      sock.on('close', () => {
        resolve(data.includes('swarm-p2p-reject'));
      });
      sock.on('error', () => resolve(true));
    });
    expect(rawRejected).toBe(true);
    expect(bridgeB.stats.rejectedHandshakes).toBeGreaterThanOrEqual(5);
  });

  it('automatically falls back to LocalWorkerMessageTransport when direct P2P endpoint is unreachable (NAT simulation)', async () => {
    const workerRun = makeRun({
      id: 'task/worker-nat/runs.ttl#run_nat',
      metadata: { ownerWebId: ALICE_WEBID, agentRole: 'worker' },
    });
    const { runStore, taskStore } = createFakePodStores([workerRun]);
    const service = new SwarmPeerSignalingService({ runStore, taskStore, capabilitySecret: createDataPlaneSecret() });

    const ownerIdentity = createSwarmPeerIdentity();
    const workerIdentity = createSwarmPeerIdentity();
    const closedPort = await getClosedLoopbackPort();

    const ownerSession = await service.joinSession({
      runId: workerRun.id,
      peerId: 'owner-nat-1',
      fingerprint: ownerIdentity.fingerprint,
      publicKey: ownerIdentity.publicKey,
      auth: solidOwner(ALICE_WEBID),
    });
    expect(ownerSession.fallback).toEqual({
      kind: 'local-worker-message',
      path: LOCAL_WORKER_MESSAGE_PATH,
    });

    const unreachableEndpoint: SwarmP2PEndpoint = {
      host: '127.0.0.1',
      port: closedPort,
      protocol: 'tcp',
      fingerprint: workerIdentity.fingerprint,
      publicKey: workerIdentity.publicKey,
    };

    const fallbackSend = vi.fn(async () => ({ accepted: true }));
    const startMs = Date.now();
    const result = await connectSwarmP2PPeer({
      session: ownerSession,
      endpoint: unreachableEndpoint,
      identity: ownerIdentity,
      connectTimeoutMs: 500,
      fallbackSender: { send: fallbackSend },
    });
    const elapsedMs = Date.now() - startMs;

    expect(elapsedMs).toBeLessThan(2_000);
    expect(result.transport).toBe('fallback');
    if (result.transport !== 'fallback') {
      throw new Error('Expected automatic NAT fallback');
    }
    expect(result.fallback).toEqual({
      kind: 'local-worker-message',
      path: LOCAL_WORKER_MESSAGE_PATH,
    });

    await result.send('steer', { action: 'pause' }, { refId: 'steer-fallback-1' });
    expect(fallbackSend).toHaveBeenCalledTimes(1);
    expect(fallbackSend).toHaveBeenCalledWith(expect.objectContaining({
      type: 'steer',
      runId: workerRun.id,
      sessionId: ownerSession.sessionId,
      fromPeerId: 'owner-nat-1',
      fromRole: 'owner',
      payload: { action: 'pause' },
      refId: 'steer-fallback-1',
    }));
    result.close();
  });
});
