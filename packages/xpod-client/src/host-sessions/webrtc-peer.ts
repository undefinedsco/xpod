import {
  createDefaultContinuationRegistry,
  defaultPiSessionRoots,
  executeContinuation,
  type ContinueCommandRunner,
  type ContinueMode,
  type HostHarnessContinuationRegistry,
} from './continue.js';
import { redactSecrets } from './redaction.js';
import type { HostHarnessScannerRegistry } from './registry.js';
import type { HostHarnessSessionMessage } from './types.js';
import { executeReadMessagesJob } from './worker.js';

export const WEBRTC_DATACHANNEL_LABEL = 'xpod-host-rpc';
export const DEFAULT_WEBRTC_CHUNK_BYTES = 48 * 1024;
export const DEFAULT_WEBRTC_MAX_CHUNKS = 256;
export const DEFAULT_WEBRTC_MAX_PENDING_ASSEMBLIES = 32;
export const DEFAULT_WEBRTC_MAX_MESSAGE_BYTES = 12 * 1024 * 1024;
export const DEFAULT_WEBRTC_REASSEMBLY_TTL_MS = 30_000;
export const DEFAULT_WEBRTC_IDLE_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_WEBRTC_MAX_PEERS = 8;

export interface WebRtcIceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface WebRtcIceCandidatePayload {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
}

export interface WebRtcSessionDescriptionPayload {
  type: 'offer' | 'answer';
  sdp: string;
}

export type HostRpcDataChannelRequest =
  | {
    type: 'rpc_request';
    id: string;
    op: 'read_messages';
    payload: {
      harnessId: string;
      nativeSessionId: string;
      afterCursor?: string;
      limit?: number;
    };
  }
  | {
    type: 'rpc_request';
    id: string;
    op: 'continue';
    payload: {
      harnessId: string;
      nativeSessionId: string;
      prompt: string;
      mode?: ContinueMode;
      sourcePath?: string;
      cwd?: string;
      handoffContext?: string;
      activeWithinSeconds?: number;
    };
  };

export type HostRpcDataChannelResponse =
  | {
    type: 'rpc_response';
    id: string;
    ok: true;
    result:
      | { messages: HostHarnessSessionMessage[]; nextCursor: string | null; hasMore: boolean }
      | { replyText: string; newNativeSessionId?: string; model?: string };
  }
  | {
    type: 'rpc_response';
    id: string;
    ok: false;
    error: {
      code: string;
      message: string;
      sessionStatus?: 'active';
      suggestion?: 'fork_or_wait';
      capabilities?: { canTakeover: boolean; canFork: boolean };
    };
  };

export interface HostRpcChunkEnvelope {
  type: 'chunk';
  id: string;
  seq: number;
  total: number;
  data: string;
}

export type HostRpcWireMessage =
  | HostRpcDataChannelRequest
  | HostRpcDataChannelResponse
  | HostRpcChunkEnvelope;

/**
 * Splits a JSON string into chunks whose JSON-escaped UTF-8 byte length fits
 * within `maxEscapedBytes` without splitting multi-byte code points (safe for
 * quotes, backslashes, newlines, CJK, and emoji payloads).
 */
function splitJsonEscapedUtf8Safe(text: string, maxEscapedBytes: number): string[] {
  const chunks: string[] = [];
  let current = '';
  let currentEscapedBytes = 0;

  for (const char of text) {
    const escapedBytes = Buffer.byteLength(JSON.stringify(char).slice(1, -1), 'utf8');
    if (currentEscapedBytes > 0 && currentEscapedBytes + escapedBytes > maxEscapedBytes) {
      chunks.push(current);
      current = char;
      currentEscapedBytes = escapedBytes;
    } else {
      current += char;
      currentEscapedBytes += escapedBytes;
    }
  }
  if (current.length > 0 || chunks.length === 0) {
    chunks.push(current);
  }
  return chunks;
}

/**
 * Encodes a JSON RPC message into one raw JSON string when <= `maxChunkBytes`,
 * or an ordered sequence of symmetric `chunk` envelopes whose final serialized
 * UTF-8 byte length is strictly <= `maxChunkBytes`.
 */
export function encodeDataChannelFrames(
  message: HostRpcDataChannelRequest | HostRpcDataChannelResponse,
  maxChunkBytes = DEFAULT_WEBRTC_CHUNK_BYTES,
): string[] {
  const serialized = JSON.stringify(message);
  if (Buffer.byteLength(serialized, 'utf8') <= maxChunkBytes) {
    return [serialized];
  }
  const safeBudget = Math.max(1024, maxChunkBytes);
  // Reserve enough overhead for up to max chunks digits so final envelope stays <= safeBudget.
  const envelopeOverhead = Buffer.byteLength(
    JSON.stringify({
      type: 'chunk',
      id: message.id,
      seq: DEFAULT_WEBRTC_MAX_CHUNKS,
      total: DEFAULT_WEBRTC_MAX_CHUNKS,
      data: '',
    } satisfies HostRpcChunkEnvelope),
    'utf8',
  );
  const dataBudget = Math.max(128, safeBudget - envelopeOverhead);
  const parts = splitJsonEscapedUtf8Safe(serialized, dataBudget);
  const total = parts.length;
  return parts.map((data, seq) => JSON.stringify({
    type: 'chunk',
    id: message.id,
    seq,
    total,
    data,
  } satisfies HostRpcChunkEnvelope));
}

interface PendingAssembly {
  total: number;
  parts: Array<string | undefined>;
  received: number;
  bytes: number;
  expiresAt: number;
}

/**
 * Stateful, bounded reassembler for symmetric DataChannel chunk envelopes.
 */
export class DataChannelFrameAssembler {
  private readonly pending = new Map<string, PendingAssembly>();
  private readonly maxChunks: number;
  private readonly maxPendingAssemblies: number;
  private readonly maxMessageBytes: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: {
    maxChunks?: number;
    maxPendingAssemblies?: number;
    maxMessageBytes?: number;
    ttlMs?: number;
    now?: () => number;
  } = {}) {
    this.maxChunks = options.maxChunks ?? DEFAULT_WEBRTC_MAX_CHUNKS;
    this.maxPendingAssemblies = options.maxPendingAssemblies ?? DEFAULT_WEBRTC_MAX_PENDING_ASSEMBLIES;
    this.maxMessageBytes = options.maxMessageBytes ?? DEFAULT_WEBRTC_MAX_MESSAGE_BYTES;
    this.ttlMs = options.ttlMs ?? DEFAULT_WEBRTC_REASSEMBLY_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  public push(raw: string): unknown | undefined {
    this.pruneExpired();
    if (Buffer.byteLength(raw, 'utf8') > this.maxMessageBytes) {
      throw new Error('DataChannel frame exceeds maximum allowed size');
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return parsed;
    }
    const frame = parsed as Record<string, unknown>;
    if (frame.type !== 'chunk') {
      return parsed;
    }

    const id = typeof frame.id === 'string' ? frame.id : '';
    const seq = typeof frame.seq === 'number' && Number.isInteger(frame.seq) ? frame.seq : -1;
    const total = typeof frame.total === 'number' && Number.isInteger(frame.total) ? frame.total : -1;
    const data = typeof frame.data === 'string' ? frame.data : undefined;

    if (!id || id.length > 128 || total <= 0 || total > this.maxChunks || seq < 0 || seq >= total || data === undefined) {
      throw new Error('Malformed DataChannel chunk envelope');
    }

    const dataBytes = Buffer.byteLength(data, 'utf8');
    let state = this.pending.get(id);
    if (!state) {
      if (this.pending.size >= this.maxPendingAssemblies) {
        throw new Error('Too many concurrent DataChannel chunk assemblies');
      }
      state = {
        total,
        parts: new Array<string | undefined>(total),
        received: 0,
        bytes: 0,
        expiresAt: this.now() + this.ttlMs,
      };
      this.pending.set(id, state);
    } else if (state.total !== total) {
      this.pending.delete(id);
      throw new Error('Inconsistent chunk total');
    }

    if (state.parts[seq] === undefined) {
      state.bytes += dataBytes;
      if (state.bytes > this.maxMessageBytes) {
        this.pending.delete(id);
        throw new Error('Reassembled DataChannel message exceeds maximum size');
      }
      state.parts[seq] = data;
      state.received += 1;
    }

    if (state.received < state.total) {
      return undefined;
    }

    this.pending.delete(id);
    const joined = state.parts.join('');
    return JSON.parse(joined);
  }

  public clear(): void {
    this.pending.clear();
  }

  private pruneExpired(): void {
    const now = this.now();
    for (const [id, entry] of this.pending.entries()) {
      if (entry.expiresAt <= now) {
        this.pending.delete(id);
      }
    }
  }
}

export interface HostWebRtcPeerManagerOptions {
  scannerRegistry?: HostHarnessScannerRegistry;
  continuationRegistry?: HostHarnessContinuationRegistry;
  homeDir?: string;
  allowedSessionRoots?: readonly string[];
  runner?: ContinueCommandRunner;
  timeoutMs?: number;
  maxPeers?: number;
  idleTimeoutMs?: number;
  maxChunkBytes?: number;
  iceServers?: WebRtcIceServerConfig[];
  onLocalCandidate?: (signalId: string, candidate: WebRtcIceCandidatePayload) => void | Promise<void>;
  onPeerStateChange?: (signalId: string, state: string) => void;
  onLog?: (message: string) => void;
  /** Optional lazy module loader override for tests. */
  loadWerift?: () => Promise<WeriftModule>;
}

interface WeriftSubscription {
  unsubscribe?: () => void;
}

interface WeriftDataChannelLike {
  label: string;
  readyState?: string;
  onMessage: { subscribe: (cb: (data: string | Buffer | ArrayBuffer) => void) => WeriftSubscription };
  stateChanged?: { subscribe: (cb: (state: string) => void) => WeriftSubscription };
  send: (data: string) => void;
  close?: () => void;
}

interface WeriftPeerConnectionLike {
  onIceCandidate: {
    subscribe: (cb: (candidate: { candidate?: string; sdpMid?: string | null; sdpMLineIndex?: number | null } | undefined) => void) => WeriftSubscription;
  };
  onDataChannel: { subscribe: (cb: (channel: WeriftDataChannelLike) => void) => WeriftSubscription };
  connectionStateChange?: { subscribe: (cb: (state: string) => void) => WeriftSubscription };
  setRemoteDescription: (desc: { type: 'offer' | 'answer'; sdp: string }) => Promise<void>;
  createAnswer: () => Promise<{ type: 'offer' | 'answer'; sdp: string }>;
  setLocalDescription: (desc: { type: 'offer' | 'answer'; sdp: string }) => Promise<void>;
  addIceCandidate: (candidate: WebRtcIceCandidatePayload) => Promise<void>;
  close: () => Promise<void> | void;
}

export interface WeriftModule {
  RTCPeerConnection: new (config?: { iceServers?: WebRtcIceServerConfig[] }) => WeriftPeerConnectionLike;
}

let cachedWeriftPromise: Promise<WeriftModule> | undefined;

async function defaultLoadWerift(): Promise<WeriftModule> {
  if (!cachedWeriftPromise) {
    // Dynamic specifier keeps werift optional for standalone CLI builds where
    // the peerDependency is absent, while still keeping it lazy and external.
    const moduleName = 'werift';
    cachedWeriftPromise = (import(moduleName) as unknown as Promise<WeriftModule>).catch((error) => {
      cachedWeriftPromise = undefined;
      throw error;
    });
  }
  return cachedWeriftPromise;
}

interface ManagedPeer {
  signalId: string;
  pc: WeriftPeerConnectionLike;
  channel?: WeriftDataChannelLike;
  assembler: DataChannelFrameAssembler;
  idleTimer?: ReturnType<typeof setTimeout>;
  closed: boolean;
}

/**
 * Host-side lazy WebRTC DataChannel RPC peer manager backed by `werift`.
 *
 * - Never loads `werift` until an offer is accepted.
 * - Accepts DataChannel label `'xpod-host-rpc'` only.
 * - Executes `read_messages` / `continue` locally with `redactSecrets()`.
 * - Chunks responses > 48 KiB symmetrically with UTF-8-safe framing.
 * - Enforces max concurrent peers (default 8) and 5m idle close.
 */
export class HostWebRtcPeerManager {
  private readonly maxPeers: number;
  private readonly idleTimeoutMs: number;
  private readonly maxChunkBytes: number;
  private readonly peers = new Map<string, ManagedPeer>();
  private readonly loadWerift: () => Promise<WeriftModule>;
  private readonly options: HostWebRtcPeerManagerOptions;

  constructor(options: HostWebRtcPeerManagerOptions = {}) {
    this.options = options;
    this.maxPeers = Math.max(1, Math.min(32, Math.floor(options.maxPeers ?? DEFAULT_WEBRTC_MAX_PEERS)));
    this.idleTimeoutMs = Math.max(1_000, Math.floor(options.idleTimeoutMs ?? DEFAULT_WEBRTC_IDLE_TIMEOUT_MS));
    this.maxChunkBytes = Math.max(1024, Math.floor(options.maxChunkBytes ?? DEFAULT_WEBRTC_CHUNK_BYTES));
    this.loadWerift = options.loadWerift ?? defaultLoadWerift;
  }

  public get activePeerCount(): number {
    return this.peers.size;
  }

  public async acceptOffer(input: {
    signalId: string;
    offer: WebRtcSessionDescriptionPayload;
    iceServers?: WebRtcIceServerConfig[];
  }): Promise<WebRtcSessionDescriptionPayload> {
    if (this.peers.has(input.signalId)) {
      await this.closePeer(input.signalId);
    }
    if (this.peers.size >= this.maxPeers) {
      throw Object.assign(
        new Error(`Maximum concurrent WebRTC peers (${this.maxPeers}) reached`),
        { code: 'max_peers_reached' },
      );
    }

    const werift = await this.loadWerift();
    const pc = new werift.RTCPeerConnection({
      iceServers: input.iceServers ?? this.options.iceServers ?? [],
    });

    const peer: ManagedPeer = {
      signalId: input.signalId,
      pc,
      assembler: new DataChannelFrameAssembler(),
      closed: false,
    };
    this.peers.set(input.signalId, peer);
    this.resetIdleTimer(peer);

    pc.onIceCandidate.subscribe((candidate) => {
      if (peer.closed || !candidate?.candidate) return;
      const payload: WebRtcIceCandidatePayload = {
        candidate: candidate.candidate,
        sdpMid: candidate.sdpMid ?? null,
        sdpMLineIndex: candidate.sdpMLineIndex ?? null,
      };
      Promise.resolve(this.options.onLocalCandidate?.(input.signalId, payload)).catch((error) => {
        this.options.onLog?.(`Failed to publish ICE candidate for ${input.signalId}: ${redactSecrets(error instanceof Error ? error.message : String(error))}`);
      });
    });

    pc.connectionStateChange?.subscribe((state) => {
      this.options.onPeerStateChange?.(input.signalId, state);
      if (state === 'closed' || state === 'failed' || state === 'disconnected') {
        void this.closePeer(input.signalId);
      }
    });

    pc.onDataChannel.subscribe((channel) => {
      if (peer.closed || channel.label !== WEBRTC_DATACHANNEL_LABEL) {
        try {
          channel.close?.();
        } catch {
          // Ignore close errors for unexpected channels.
        }
        return;
      }
      peer.channel = channel;
      this.resetIdleTimer(peer);
      channel.stateChanged?.subscribe((state) => {
        if (state === 'closed') {
          void this.closePeer(input.signalId);
        }
      });
      channel.onMessage.subscribe((raw) => {
        if (peer.closed) return;
        this.resetIdleTimer(peer);
        const text = typeof raw === 'string'
          ? raw
          : raw instanceof ArrayBuffer
            ? Buffer.from(raw).toString('utf8')
            : Buffer.from(raw).toString('utf8');
        void this.handleChannelMessage(peer, channel, text);
      });
    });

    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: input.offer.sdp });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      return { type: 'answer', sdp: answer.sdp };
    } catch (error) {
      await this.closePeer(input.signalId);
      throw error;
    }
  }

  public async addRemoteCandidate(signalId: string, candidate: WebRtcIceCandidatePayload): Promise<boolean> {
    const peer = this.peers.get(signalId);
    if (!peer || peer.closed) return false;
    await peer.pc.addIceCandidate(candidate);
    return true;
  }

  public async closePeer(signalId: string): Promise<void> {
    const peer = this.peers.get(signalId);
    if (!peer || peer.closed) return;
    peer.closed = true;
    this.peers.delete(signalId);
    if (peer.idleTimer) {
      clearTimeout(peer.idleTimer);
      peer.idleTimer = undefined;
    }
    peer.assembler.clear();
    try {
      peer.channel?.close?.();
    } catch {
      // Ignore close errors.
    }
    try {
      await peer.pc.close();
    } catch {
      // Ignore close errors.
    }
  }

  public async closeAll(): Promise<void> {
    const ids = [...this.peers.keys()];
    await Promise.allSettled(ids.map((id) => this.closePeer(id)));
  }

  private resetIdleTimer(peer: ManagedPeer): void {
    if (peer.idleTimer) {
      clearTimeout(peer.idleTimer);
    }
    peer.idleTimer = setTimeout(() => {
      this.options.onLog?.(`Closing idle WebRTC peer ${peer.signalId}`);
      void this.closePeer(peer.signalId);
    }, this.idleTimeoutMs);
    peer.idleTimer.unref?.();
  }

  private sendResponse(channel: WeriftDataChannelLike, response: HostRpcDataChannelResponse): void {
    const frames = encodeDataChannelFrames(response, this.maxChunkBytes);
    for (const frame of frames) {
      channel.send(frame);
    }
  }

  private async handleChannelMessage(
    peer: ManagedPeer,
    channel: WeriftDataChannelLike,
    text: string,
  ): Promise<void> {
    let decoded: unknown;
    try {
      decoded = peer.assembler.push(text);
    } catch (error) {
      this.options.onLog?.(`Invalid DataChannel frame on ${peer.signalId}: ${redactSecrets(error instanceof Error ? error.message : String(error))}`);
      return;
    }
    if (decoded === undefined) {
      return;
    }
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      return;
    }
    const req = decoded as Partial<HostRpcDataChannelRequest> & { id?: unknown; type?: unknown; op?: unknown; payload?: unknown };
    if (req.type !== 'rpc_request' || typeof req.id !== 'string' || !req.id.trim()) {
      return;
    }
    const id = req.id.trim();
    const response = await this.executeRpc(id, req.op, req.payload);
    if (!peer.closed) {
      try {
        this.sendResponse(channel, response);
      } catch (error) {
        this.options.onLog?.(`Failed sending WebRTC response on ${peer.signalId}: ${redactSecrets(error instanceof Error ? error.message : String(error))}`);
      }
    }
  }

  private async executeRpc(id: string, op: unknown, rawPayload: unknown): Promise<HostRpcDataChannelResponse> {
    const payload = rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
      ? rawPayload as Record<string, unknown>
      : {};
    try {
      if (op === 'read_messages') {
        const harnessId = typeof payload.harnessId === 'string' ? payload.harnessId.trim() : '';
        const nativeSessionId = typeof payload.nativeSessionId === 'string' ? payload.nativeSessionId.trim() : '';
        if (!harnessId || !nativeSessionId) {
          return {
            type: 'rpc_response',
            id,
            ok: false,
            error: { code: 'invalid_request', message: 'harnessId and nativeSessionId are required' },
          };
        }
        const page = await executeReadMessagesJob(
          {
            harnessId,
            nativeSessionId,
            ...(typeof payload.afterCursor === 'string' ? { afterCursor: payload.afterCursor } : {}),
            ...(typeof payload.limit === 'number' ? { limit: payload.limit } : {}),
          },
          { scannerRegistry: this.options.scannerRegistry, homeDir: this.options.homeDir },
        );
        return {
          type: 'rpc_response',
          id,
          ok: true,
          result: {
            messages: page.messages.map((msg) => ({
              key: msg.key,
              role: msg.role,
              content: redactSecrets(msg.content),
              createdAt: msg.createdAt,
              ...(msg.senderName ? { senderName: redactSecrets(msg.senderName) } : {}),
            })),
            nextCursor: page.nextCursor,
            hasMore: page.hasMore,
          },
        };
      }

      if (op === 'continue') {
        const harnessId = typeof payload.harnessId === 'string' ? payload.harnessId.trim() : '';
        const nativeSessionId = typeof payload.nativeSessionId === 'string' ? payload.nativeSessionId.trim() : '';
        const prompt = typeof payload.prompt === 'string' ? payload.prompt : '';
        if (!harnessId || !nativeSessionId) {
          return {
            type: 'rpc_response',
            id,
            ok: false,
            error: { code: 'invalid_request', message: 'harnessId and nativeSessionId are required' },
          };
        }
        const allowedSessionRoots = this.options.allowedSessionRoots ?? defaultPiSessionRoots();
        const registry = this.options.continuationRegistry ?? createDefaultContinuationRegistry({
          allowedSessionRoots,
        });
        const mode: ContinueMode = payload.mode === 'fork' || payload.mode === 'takeover' ? payload.mode : 'resume';
        const execResult = await executeContinuation({
          harnessId,
          nativeSessionId,
          prompt,
          mode,
          sourcePath: typeof payload.sourcePath === 'string' ? payload.sourcePath : undefined,
          cwd: typeof payload.cwd === 'string' ? payload.cwd : undefined,
          handoffContext: typeof payload.handoffContext === 'string' ? payload.handoffContext : undefined,
          activeWithinSeconds: typeof payload.activeWithinSeconds === 'number' ? payload.activeWithinSeconds : 600,
          allowedSessionRoots: harnessId === 'pi' ? allowedSessionRoots : undefined,
          timeoutMs: this.options.timeoutMs,
          registry,
          runner: this.options.runner,
        });
        if (execResult.ok) {
          return {
            type: 'rpc_response',
            id,
            ok: true,
            result: {
              replyText: redactSecrets(execResult.replyText),
              ...(execResult.newNativeSessionId ? { newNativeSessionId: execResult.newNativeSessionId } : {}),
              ...(execResult.model ? { model: execResult.model } : {}),
            },
          };
        }
        if (execResult.code === 'session_busy') {
          return {
            type: 'rpc_response',
            id,
            ok: false,
            error: {
              code: 'session_busy',
              sessionStatus: 'active',
              suggestion: 'fork_or_wait',
              capabilities: 'capabilities' in execResult ? execResult.capabilities : { canTakeover: false, canFork: true },
              message: redactSecrets(execResult.message),
            },
          };
        }
        return {
          type: 'rpc_response',
          id,
          ok: false,
          error: {
            code: execResult.code || 'execution_failed',
            message: redactSecrets(execResult.message),
          },
        };
      }

      return {
        type: 'rpc_response',
        id,
        ok: false,
        error: { code: 'unsupported_op', message: `Unsupported host RPC op: ${String(op)}` },
      };
    } catch (error) {
      return {
        type: 'rpc_response',
        id,
        ok: false,
        error: {
          code: 'execution_failed',
          message: redactSecrets(error instanceof Error ? error.message : String(error)),
        },
      };
    }
  }
}
