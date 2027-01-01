import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PER_HARNESS_SCAN_LIMIT,
  DEFAULT_SCAN_LIMIT,
  DataChannelFrameAssembler,
  HostHarnessScannerRegistry,
  HostWebRtcPeerManager,
  WEBRTC_DATACHANNEL_LABEL,
  encodeDataChannelFrames,
  type HostHarnessSessionScanner,
  type HostHarnessSessionSummary,
  type HostRpcDataChannelResponse,
} from '@undefineds.co/xpod-client';
import type { ApiServer } from '../../src/api/ApiServer';
import type { AuthenticatedRequest } from '../../src/api/middleware/AuthMiddleware';
import { registerHostSessionRoutes } from '../../src/api/handlers/HostSessionSyncHandler';
import { HostSessionContinueBroker } from '../../src/api/service/HostSessionContinueBroker';
import {
  InMemoryWebRtcSignalingStore,
  WEBRTC_MAX_FRAME_BYTES,
  WEBRTC_MAX_PENDING_PER_OWNER,
} from '../../src/api/service/host-sessions/webrtc-signaling';

const alice = 'https://id.example/alice#me';
const bob = 'https://id.example/bob#me';
const alicePod = 'https://pods.example/alice/';
const deviceId = 'dev_alice_mac';

function createMockServer() {
  const routes = new Map<string, Function>();
  const register = (method: string, routePath: string, handler: Function) => {
    routes.set(`${method} ${routePath}`, handler);
  };
  const server = {
    get: vi.fn((p: string, h: Function) => register('GET', p, h)),
    post: vi.fn((p: string, h: Function) => register('POST', p, h)),
    delete: vi.fn((p: string, h: Function) => register('DELETE', p, h)),
  } as unknown as ApiServer;
  return { server, routes };
}

function createRequest(
  url: string,
  body?: unknown,
  auth?: { type: 'solid'; webId: string } | { type: 'node'; nodeId: string },
  headers: Record<string, string> = {},
): AuthenticatedRequest {
  const req = new PassThrough() as PassThrough & AuthenticatedRequest;
  req.url = url;
  req.headers = { host: 'xpod.example', ...headers };
  req.auth = auth as any;
  if (body !== undefined) req.end(JSON.stringify(body));
  else req.end();
  return req;
}

function createResponse() {
  let text = '';
  const response = {
    statusCode: 0,
    writableEnded: false,
    destroyed: false,
    headers: {} as Record<string, string>,
    setHeader(name: string, value: string) {
      this.headers[name] = value;
    },
    end(chunk?: string) {
      this.writableEnded = true;
      text += chunk ?? '';
    },
    once: vi.fn(),
    off: vi.fn(),
  };
  return {
    response,
    body: () => JSON.parse(text) as Record<string, any>,
  };
}

function makeSession(harnessId: string, index: number, updatedAtMs: number): HostHarnessSessionSummary {
  const ts = new Date(updatedAtMs).toISOString();
  return {
    harnessId,
    harnessName: harnessId,
    nativeSessionId: `${harnessId}_${index}`,
    title: `${harnessId} session ${index}`,
    sourcePath: `/tmp/${harnessId}/${index}.jsonl`,
    status: 'completed',
    resumable: true,
    createdAt: ts,
    updatedAt: ts,
    messageCount: 2,
    messages: [],
  };
}

describe('per-harness host-session scan limit', () => {
  it('defaults to 60 total and 20 per harness so noisy harnesses do not crowd out older Codex sessions', async () => {
    expect(DEFAULT_SCAN_LIMIT).toBe(60);
    expect(DEFAULT_PER_HARNESS_SCAN_LIMIT).toBe(20);

    const base = Date.parse('2026-12-30T00:00:00.000Z');
    const claudeScanner: HostHarnessSessionScanner = {
      id: 'claude-code',
      displayName: 'Claude Code',
      resumable: true,
      scan: async () => Array.from({ length: 45 }, (_, i) => makeSession('claude-code', i, base - i * 1_000)),
    };
    const codexScanner: HostHarnessSessionScanner = {
      id: 'codex',
      displayName: 'Codex',
      resumable: true,
      scan: async () => Array.from({ length: 25 }, (_, i) => makeSession('codex', i, base - 100_000_000 - i * 1_000)),
    };

    const registry = new HostHarnessScannerRegistry()
      .register(claudeScanner)
      .register(codexScanner);

    const results = await registry.scan();
    const claudeCount = results.filter((s) => s.harnessId === 'claude-code').length;
    const codexCount = results.filter((s) => s.harnessId === 'codex').length;
    expect(claudeCount).toBe(20);
    expect(codexCount).toBe(20);
    expect(results).toHaveLength(40);

    // Explicit perHarnessLimit override is respected.
    const custom = await registry.scan({ perHarnessLimit: 5, limit: 10 });
    expect(custom.filter((s) => s.harnessId === 'claude-code')).toHaveLength(5);
    expect(custom.filter((s) => s.harnessId === 'codex')).toHaveLength(5);

    // Single-harness explicit limit preserves caller override (e.g., executeReadMessagesJob limit: 100).
    const single = await registry.scan({ harnessIds: ['claude-code'], limit: 35 });
    expect(single).toHaveLength(35);
  });
});

describe('InMemoryWebRtcSignalingStore & routes', () => {
  const stores: InMemoryWebRtcSignalingStore[] = [];
  const brokers: HostSessionContinueBroker[] = [];

  afterEach(() => {
    while (stores.length > 0) stores.pop()!.dispose();
    while (brokers.length > 0) brokers.pop()!.close();
  });

  it('handles offer/answer/candidates, webrtc=1 heartbeat, owner isolation, 32 KiB limit, 64 pending cap, and 60s TTL', async () => {
    let nowMs = 1_000_000;
    const signaling = new InMemoryWebRtcSignalingStore({ now: () => new Date(nowMs) });
    const broker = new HostSessionContinueBroker({ now: () => new Date(nowMs) });
    stores.push(signaling);
    brokers.push(broker);

    const { server, routes } = createMockServer();
    registerHostSessionRoutes(server, {
      broker,
      webrtcSignaling: signaling,
      ownedDeviceIds: async (webId) => (webId === alice ? [deviceId] : []),
    });

    // Host polls with webrtc=1 -> advertises WebRTC capability.
    const initialPoll = createResponse();
    await routes.get('GET /api/host-sessions/device/jobs/next')!(
      createRequest(`/api/host-sessions/device/jobs/next?deviceId=${deviceId}&wait=0&webrtc=1`, undefined, { type: 'solid', webId: alice }),
      initialPoll.response,
      {},
    );
    expect(initialPoll.response.statusCode).toBe(200);
    expect(broker.isDeviceWebRtcSupported(deviceId)).toBe(true);

    // Bob cannot create a WebRTC offer for Alice's device.
    const bobDenied = createResponse();
    await routes.get('POST /api/host-sessions/webrtc/sessions')!(
      createRequest('/api/host-sessions/webrtc/sessions', {
        deviceId,
        offer: { type: 'offer', sdp: 'v=0\r\n' },
      }, { type: 'solid', webId: bob }),
      bobDenied.response,
      {},
    );
    expect(bobDenied.response.statusCode).toBe(403);

    // Alice creates an offer -> returns signalId and enqueues op: 'webrtc_offer' job.
    const created = createResponse();
    await routes.get('POST /api/host-sessions/webrtc/sessions')!(
      createRequest('/api/host-sessions/webrtc/sessions', {
        deviceId,
        offer: { type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n' },
      }, { type: 'solid', webId: alice }, { 'x-xpod-pod-url': alicePod }),
      created.response,
      {},
    );
    expect(created.response.statusCode).toBe(201);
    const { signalId, jobId } = created.body();
    expect(signalId).toMatch(/^webrtc_/);
    expect(jobId).toMatch(/^hscj_/);

    // Host claims the webrtc_offer job.
    const claimRes = createResponse();
    await routes.get('GET /api/host-sessions/device/jobs/next')!(
      createRequest(`/api/host-sessions/device/jobs/next?deviceId=${deviceId}&wait=0&webrtc=1`, undefined, { type: 'solid', webId: alice }),
      claimRes.response,
      {},
    );
    const claimed = claimRes.body().job;
    expect(claimed.op).toBe('webrtc_offer');
    expect(claimed.request.signalId).toBe(signalId);

    // Host posts SDP answer through existing job completion endpoint.
    const completeRes = createResponse();
    await routes.get('POST /api/host-sessions/device/jobs/:jobId/complete')!(
      createRequest(`/api/host-sessions/device/jobs/${jobId}/complete`, {
        deviceId,
        claimToken: claimed.claimToken,
        outcome: { ok: true, answer: { type: 'answer', sdp: 'v=0\r\na=answer\r\n' } },
      }, { type: 'solid', webId: alice }),
      completeRes.response,
      { jobId },
    );
    expect(completeRes.response.statusCode).toBe(200);

    // Client and host exchange ICE candidates.
    const clientCand = createResponse();
    await routes.get('POST /api/host-sessions/webrtc/sessions/:signalId/candidates')!(
      createRequest(`/api/host-sessions/webrtc/sessions/${signalId}/candidates`, {
        candidate: { candidate: 'candidate:client1', sdpMid: '0', sdpMLineIndex: 0 },
      }, { type: 'solid', webId: alice }),
      clientCand.response,
      { signalId },
    );
    expect(clientCand.response.statusCode).toBe(200);

    const hostCand = createResponse();
    await routes.get('POST /api/host-sessions/webrtc/sessions/:signalId/candidates')!(
      createRequest(`/api/host-sessions/webrtc/sessions/${signalId}/candidates`, {
        role: 'host',
        deviceId,
        candidate: { candidate: 'candidate:host1', sdpMid: '0', sdpMLineIndex: 0 },
      }, { type: 'solid', webId: alice }),
      hostCand.response,
      { signalId },
    );
    expect(hostCand.response.statusCode).toBe(200);

    // Alice polls session and sees answer + candidates.
    const alicePoll = createResponse();
    await routes.get('GET /api/host-sessions/webrtc/sessions/:signalId')!(
      createRequest(`/api/host-sessions/webrtc/sessions/${signalId}`, undefined, { type: 'solid', webId: alice }),
      alicePoll.response,
      { signalId },
    );
    expect(alicePoll.response.statusCode).toBe(200);
    expect(alicePoll.body()).toMatchObject({
      signalId,
      deviceId,
      status: 'answered',
      answer: { type: 'answer', sdp: 'v=0\r\na=answer\r\n' },
      clientCandidates: [{ candidate: 'candidate:client1', sdpMid: '0', sdpMLineIndex: 0 }],
      hostCandidates: [{ candidate: 'candidate:host1', sdpMid: '0', sdpMLineIndex: 0 }],
    });

    // Strict owner isolation: Bob gets 404 on Alice's signaling session.
    const bobPoll = createResponse();
    await routes.get('GET /api/host-sessions/webrtc/sessions/:signalId')!(
      createRequest(`/api/host-sessions/webrtc/sessions/${signalId}`, undefined, { type: 'solid', webId: bob }),
      bobPoll.response,
      { signalId },
    );
    expect(bobPoll.response.statusCode).toBe(404);

    // Oversized frame (> 32 KiB) is rejected with 413.
    const huge = createResponse();
    await routes.get('POST /api/host-sessions/webrtc/sessions')!(
      createRequest('/api/host-sessions/webrtc/sessions', {
        deviceId,
        offer: { type: 'offer', sdp: 'A'.repeat(WEBRTC_MAX_FRAME_BYTES + 100) },
      }, { type: 'solid', webId: alice }),
      huge.response,
      {},
    );
    expect(huge.response.statusCode).toBe(413);

    // Max 64 pending sessions per owner.
    for (let i = 0; i < WEBRTC_MAX_PENDING_PER_OWNER; i += 1) {
      signaling.createSession({ ownerWebId: alice, deviceId, offer: { type: 'offer', sdp: 'v=0' } });
    }
    expect(() => signaling.createSession({
      ownerWebId: alice,
      deviceId,
      offer: { type: 'offer', sdp: 'v=0' },
    })).toThrow(/Too many pending/i);

    // 60s TTL expiration clears sessions.
    nowMs += 60_001;
    expect(signaling.getSession(signalId, alice)).toBeUndefined();
  });
});

describe('HostWebRtcPeerManager loopback E2E', () => {
  it('chunks and reassembles >48 KiB UTF-8/CJK payloads symmetrically', () => {
    const payload: HostRpcDataChannelResponse = {
      type: 'rpc_response',
      id: 'req_chunk_1',
      ok: true,
      result: {
        messages: [{
          key: 'm1',
          role: 'assistant',
          content: '中文内容😀'.repeat(8_000),
          createdAt: '2026-12-30T00:00:00.000Z',
        }],
        nextCursor: null,
        hasMore: false,
      },
    };
    const frames = encodeDataChannelFrames(payload);
    expect(frames.length).toBeGreaterThan(1);
    for (const frame of frames) {
      expect(Buffer.byteLength(frame, 'utf8')).toBeLessThanOrEqual(48 * 1024);
    }

    const assembler = new DataChannelFrameAssembler();
    let decoded: unknown;
    for (const frame of frames) {
      decoded = assembler.push(frame);
    }
    expect(decoded).toEqual(payload);
  });

  it('keeps JSON-escaped worst-case chunk envelopes strictly <= 48 KiB and caps pending assemblies', () => {
    const worstCase: HostRpcDataChannelResponse = {
      type: 'rpc_response',
      id: 'req_escape_1',
      ok: true,
      result: {
        messages: [{
          key: 'm1',
          role: 'assistant',
          // Quotes, backslashes, and newlines double under JSON.stringify.
          content: '"\\\n'.repeat(20_000),
          createdAt: '2026-12-30T00:00:00.000Z',
        }],
        nextCursor: null,
        hasMore: false,
      },
    };
    const frames = encodeDataChannelFrames(worstCase);
    expect(frames.length).toBeGreaterThan(2);
    for (const frame of frames) {
      expect(Buffer.byteLength(frame, 'utf8')).toBeLessThanOrEqual(48 * 1024);
    }
    const assembler = new DataChannelFrameAssembler({ maxPendingAssemblies: 2 });
    let decoded: unknown;
    for (const frame of frames) {
      decoded = assembler.push(frame);
    }
    expect(decoded).toEqual(worstCase);

    assembler.push(JSON.stringify({ type: 'chunk', id: 'a', seq: 0, total: 2, data: 'x' }));
    assembler.push(JSON.stringify({ type: 'chunk', id: 'b', seq: 0, total: 2, data: 'y' }));
    expect(() => assembler.push(JSON.stringify({ type: 'chunk', id: 'c', seq: 0, total: 2, data: 'z' })))
      .toThrow(/Too many concurrent/i);
  });

  it('exposes webrtcSupported on GET /api/host-sessions from broker heartbeat state', async () => {
    const broker = new HostSessionContinueBroker();
    const { server, routes } = createMockServer();
    const dataPlane = {
      listSessions: vi.fn(async () => ({
        podUrl: alicePod,
        storage: 'catalog' as const,
        sessions: [
          { deviceId, sessionKey: 's1', deviceOnline: true },
          { deviceId: 'dev_legacy', sessionKey: 's2', deviceOnline: false },
        ],
      })),
    } as any;
    registerHostSessionRoutes(server, { broker, dataPlane });

    const beforeRes = createResponse();
    await routes.get('GET /api/host-sessions')!(
      createRequest('/api/host-sessions', undefined, { type: 'solid', webId: alice }),
      beforeRes.response,
      {},
    );
    expect(beforeRes.body().sessions).toEqual([
      expect.objectContaining({ deviceId, webrtcSupported: false }),
      expect.objectContaining({ deviceId: 'dev_legacy', webrtcSupported: false }),
    ]);

    await broker.waitForNextJob({ deviceId, waitMs: 0, webrtcSupported: true });
    const afterRes = createResponse();
    await routes.get('GET /api/host-sessions')!(
      createRequest('/api/host-sessions', undefined, { type: 'solid', webId: alice }),
      afterRes.response,
      {},
    );
    expect(afterRes.body().sessions).toEqual([
      expect.objectContaining({ deviceId, webrtcSupported: true }),
      expect.objectContaining({ deviceId: 'dev_legacy', webrtcSupported: false }),
    ]);
    broker.close();
  });

  it('completes real werift DataChannel exchange with >48 KiB chunking, secret redaction, max-peer cap, and idle close', async () => {
    const { RTCPeerConnection } = await import('werift');
    const cjkMessage = (idx: number) => `msg${idx} secret=sk-test1234567890abcdefghijklmnop ${'长文本测试'.repeat(700)}`;
    const scanner: HostHarnessSessionScanner = {
      id: 'codex',
      displayName: 'Codex',
      resumable: true,
      scan: async () => [{
        ...makeSession('codex', 1, Date.now()),
        messages: Array.from({ length: 12 }, (_, idx) => ({
          key: `m${idx}`,
          role: 'assistant' as const,
          content: cjkMessage(idx),
          createdAt: '2026-12-30T00:00:00.000Z',
        })),
      }],
    };
    const registry = new HostHarnessScannerRegistry().register(scanner);
    const signaling = new InMemoryWebRtcSignalingStore();
    const manager = new HostWebRtcPeerManager({
      scannerRegistry: registry,
      maxPeers: 2,
      idleTimeoutMs: 1_500,
      onLocalCandidate: async (signalId, candidate) => {
        await signaling.addCandidate({ signalId, role: 'host', candidate, ownerWebId: alice, deviceId });
      },
    });

    const clientPc = new RTCPeerConnection({ iceServers: [] });
    const assembler = new DataChannelFrameAssembler();
    let receivedFrameCount = 0;

    try {
      const dc = clientPc.createDataChannel(WEBRTC_DATACHANNEL_LABEL);
      const offer = await clientPc.createOffer();
      await clientPc.setLocalDescription(offer);

      const session = signaling.createSession({ ownerWebId: alice, deviceId, offer });
      clientPc.onIceCandidate.subscribe((candidate) => {
        if (!candidate?.candidate) return;
        void manager.addRemoteCandidate(session.signalId, {
          candidate: candidate.candidate,
          sdpMid: candidate.sdpMid ?? null,
          sdpMLineIndex: candidate.sdpMLineIndex ?? null,
        });
      });

      const answer = await manager.acceptOffer({ signalId: session.signalId, offer: { type: 'offer', sdp: offer.sdp! } });
      const recorded = signaling.recordAnswer({
        signalId: session.signalId,
        ownerWebId: alice,
        deviceId,
        answer,
      });
      await clientPc.setRemoteDescription(recorded.answer!);

      // Forward any host ICE candidates gathered into clientPc.
      const view = signaling.getSession(session.signalId, alice)!;
      for (const candidate of view.hostCandidates) {
        await clientPc.addIceCandidate(candidate);
      }

      const rpcResponse = await new Promise<HostRpcDataChannelResponse>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('DataChannel RPC timeout')), 10_000);
        dc.stateChanged.subscribe((state) => {
          if (state === 'open') {
            for (const frame of encodeDataChannelFrames({
              type: 'rpc_request',
              id: 'rpc_1',
              op: 'read_messages',
              payload: { harnessId: 'codex', nativeSessionId: 'codex_1', limit: 20 },
            })) {
              dc.send(frame);
            }
          }
        });
        dc.onMessage.subscribe((raw) => {
          receivedFrameCount += 1;
          const text = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
          const assembled = assembler.push(text);
          if (assembled !== undefined) {
            clearTimeout(timer);
            resolve(assembled as HostRpcDataChannelResponse);
          }
        });
      });

      expect(receivedFrameCount).toBeGreaterThan(1);
      expect(rpcResponse.ok).toBe(true);
      if (rpcResponse.ok && 'messages' in rpcResponse.result) {
        expect(rpcResponse.result.messages).toHaveLength(12);
        const totalBytes = Buffer.byteLength(JSON.stringify(rpcResponse), 'utf8');
        expect(totalBytes).toBeGreaterThan(48 * 1024);
        expect(rpcResponse.result.messages[0]!.content).not.toContain('sk-test1234567890abcdefghijklmnop');
        expect(rpcResponse.result.messages[0]!.content).toContain('[REDACTED]');
      }

      // Max peer cap enforced cleanly (maxPeers: 2 in this test).
      const offer2 = await (new RTCPeerConnection({ iceServers: [] })).createOffer();
      await manager.acceptOffer({ signalId: 'webrtc_peer2', offer: { type: 'offer', sdp: offer2.sdp! } });
      await expect(manager.acceptOffer({
        signalId: 'webrtc_peer3',
        offer: { type: 'offer', sdp: offer2.sdp! },
      })).rejects.toMatchObject({ code: 'max_peers_reached' });
      expect(manager.activePeerCount).toBe(2);

      // Idle close cleans up automatically.
      await new Promise((r) => setTimeout(r, 1_800));
      expect(manager.activePeerCount).toBe(0);
    } finally {
      await manager.closeAll();
      await clientPc.close();
      signaling.dispose();
    }
  });
});
