import { getLoggerFor } from 'global-logger-factory';
import {
  connectSwarmP2PPeer,
  createSwarmPeerIdentity,
  DEFAULT_SWARM_P2P_MAX_FRAME_BYTES,
  SwarmP2PConnection,
  SwarmP2PServer,
  type AuthenticatedSwarmPeer,
  type SwarmP2PEndpoint,
  type SwarmP2PFallbackSender,
  type SwarmP2PMessageEnvelope,
  type SwarmP2PPeerConnectResult,
  type SwarmPeerCapabilityVerifier,
  type SwarmPeerIdentity,
} from '../../edge/reachability/SwarmP2PDataPlane';
import type { SwarmPeerSignalingClient } from '../../edge/reachability/SwarmPeerSignalingClient';
import type { JoinPeerSessionResult, SwarmPeerSignalFrame } from '../../edge/reachability/types';
import type { RunLiveStepBuffer } from './RunLiveStepBuffer';
import type { RunStepRecordData } from './store';

export interface SwarmP2PWorkerBridgeStats {
  streamDeltasSent: number;
  streamDeltasDroppedBackpressure: number;
  steerReceived: number;
  siblingSyncReceived: number;
  siblingSyncSent: number;
  rejectedHandshakes: number;
  activeConnections: number;
}

export interface SwarmP2PWorkerBridgeOptions {
  runId: string;
  peerId: string;
  parentTaskId?: string;
  ownedPaths?: string[];
  identity?: SwarmPeerIdentity;
  listenHost?: string;
  listenPort?: number;
  advertiseHost?: string;
  advertisePort?: number;
  sessionId?: string;
  signaling: SwarmPeerSignalingClient;
  verifyPeerCapability: SwarmPeerCapabilityVerifier;
  liveStepBuffer?: RunLiveStepBuffer;
  onSteer?: (message: SwarmP2PMessageEnvelope) => void | Promise<void>;
  onSiblingSync?: (message: SwarmP2PMessageEnvelope) => void | Promise<void>;
  onPeerConnected?: (peer: AuthenticatedSwarmPeer) => void;
  onPeerDisconnected?: (peer: AuthenticatedSwarmPeer, reason?: string) => void;
  allowPeer?: (peer: AuthenticatedSwarmPeer) => boolean | Promise<boolean>;
  maxFrameBytes?: number;
  maxBufferedBytes?: number;
  maxConnections?: number;
  idleTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  /** Subscribe to signaling SSE to auto-reply with direct endpoint when new peers send offers. Defaults to true. */
  autoSignalEndpoint?: boolean;
}

/**
 * Bridges a running Worker's `RunLiveStepBuffer` and control/coordination callbacks
 * onto an encrypted, capability-verified direct TCP P2P data plane.
 *
 * Guarantees:
 * - Zero Pod writes during live stream delta emission, steering, or sibling coordination
 * - Zero data-plane bytes relayed through Xpod signaling routes
 * - Never logs secrets, tokens, or raw `peerCapability`
 */
export class SwarmP2PWorkerBridge {
  private readonly logger = getLoggerFor('SwarmP2PWorkerBridge');
  public readonly identity: SwarmPeerIdentity;
  private readonly maxFrameBytes: number;
  private readonly server: SwarmP2PServer;
  private readonly connectionsByPeerId = new Map<string, SwarmP2PConnection>();
  private readonly advertisedToPeers = new Set<string>();
  private session?: JoinPeerSessionResult;
  private advertisedEndpoint?: SwarmP2PEndpoint;
  private unsubscribeSteps?: () => void;
  private signalAbortController?: AbortController;
  private signalLoopPromise?: Promise<void>;
  private started = false;
  private stopped = false;

  private readonly counters = {
    streamDeltasSent: 0,
    streamDeltasDroppedBackpressure: 0,
    steerReceived: 0,
    siblingSyncReceived: 0,
    siblingSyncSent: 0,
    rejectedHandshakes: 0,
  };

  public constructor(private readonly options: SwarmP2PWorkerBridgeOptions) {
    this.identity = options.identity ?? createSwarmPeerIdentity();
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_SWARM_P2P_MAX_FRAME_BYTES;
    this.server = new SwarmP2PServer({
      runId: options.runId,
      peerId: options.peerId,
      peerRole: 'worker',
      identity: this.identity,
      verifyPeerCapability: options.verifyPeerCapability,
      expectedSessionId: options.sessionId,
      host: options.listenHost ?? '127.0.0.1',
      port: options.listenPort ?? 0,
      maxFrameBytes: this.maxFrameBytes,
      maxBufferedBytes: options.maxBufferedBytes,
      maxConnections: options.maxConnections,
      idleTimeoutMs: options.idleTimeoutMs,
      handshakeTimeoutMs: options.handshakeTimeoutMs,
      allowPeer: options.allowPeer,
      onConnection: (connection) => this.handleConnection(connection),
      onRejected: (reason) => {
        this.counters.rejectedHandshakes += 1;
        this.logger.warn(`Rejected P2P peer handshake for run ${options.runId}: ${reason}`);
      },
    });
  }

  public get endpoint(): SwarmP2PEndpoint | undefined {
    return this.advertisedEndpoint;
  }

  public get sessionInfo(): JoinPeerSessionResult | undefined {
    return this.session;
  }

  public get stats(): SwarmP2PWorkerBridgeStats {
    return {
      ...this.counters,
      activeConnections: this.connectionsByPeerId.size,
    };
  }

  public async start(): Promise<{ session: JoinPeerSessionResult; endpoint: SwarmP2PEndpoint }> {
    if (this.started) {
      return { session: this.session!, endpoint: this.advertisedEndpoint! };
    }
    this.started = true;

    await this.server.listen();
    const endpoint = this.server.endpoint({
      ...(this.options.advertiseHost ? { host: this.options.advertiseHost } : {}),
      ...(this.options.advertisePort ? { port: this.options.advertisePort } : {}),
    });
    this.advertisedEndpoint = endpoint;

    const session = await this.options.signaling.joinSession({
      ...(this.options.sessionId ? { sessionId: this.options.sessionId } : {}),
      peerId: this.options.peerId,
      fingerprint: this.identity.fingerprint,
      publicKey: this.identity.publicKey,
    });
    this.session = session;

    // Advertise direct endpoint to peers already present in the signaling session.
    for (const peer of session.peers) {
      if (peer.peerId === this.options.peerId) {
        continue;
      }
      await this.advertiseEndpointTo(peer.peerId).catch(() => undefined);
    }

    if (this.options.autoSignalEndpoint !== false) {
      this.startSignalListener(session);
    }

    if (this.options.liveStepBuffer) {
      this.unsubscribeSteps = this.options.liveStepBuffer.subscribe(
        this.options.runId,
        (step) => this.broadcastStreamDelta(step),
      );
    }

    return { session, endpoint };
  }

  /**
   * Push a live `RunLiveStepBuffer` step directly over P2P to all connected `owner`/`superagent` peers.
   */
  public broadcastStreamDelta(step: RunStepRecordData): number {
    let delivered = 0;
    for (const conn of this.connectionsByPeerId.values()) {
      if (conn.isClosed) {
        continue;
      }
      if (conn.remotePeer.peerRole !== 'owner' && conn.remotePeer.peerRole !== 'superagent') {
        continue;
      }
      try {
        const ok = conn.send('stream_delta', step, {
          refId: step.id,
          ...(this.options.ownedPaths ? { ownedPaths: this.options.ownedPaths } : {}),
        });
        if (ok) {
          delivered += 1;
          this.counters.streamDeltasSent += 1;
        } else {
          this.counters.streamDeltasDroppedBackpressure += 1;
        }
      } catch {
        this.counters.streamDeltasDroppedBackpressure += 1;
      }
    }
    return delivered;
  }

  /**
   * Send a read-only `sibling_sync` coordination message over an existing direct P2P connection.
   */
  public sendSiblingSync(
    targetPeerId: string,
    payload: unknown,
    options?: { refId?: string; parentTaskId?: string },
  ): boolean {
    const conn = this.connectionsByPeerId.get(targetPeerId);
    if (!conn || conn.isClosed) {
      throw new Error(`No active direct P2P connection to sibling peer ${targetPeerId}`);
    }
    const ok = conn.send('sibling_sync', payload, {
      ...(options?.refId ? { refId: options.refId } : {}),
      ...(options?.parentTaskId ?? this.options.parentTaskId
        ? { parentTaskId: options?.parentTaskId ?? this.options.parentTaskId }
        : {}),
    });
    if (ok) {
      this.counters.siblingSyncSent += 1;
    }
    return ok;
  }

  /**
   * Open an encrypted outbound direct P2P connection to a sibling Worker's advertised endpoint.
   */
  public async connectToSibling(input: {
    session: JoinPeerSessionResult;
    endpoint: SwarmP2PEndpoint;
    targetPeerId: string;
    connectTimeoutMs?: number;
    handshakeTimeoutMs?: number;
    fallbackSender?: SwarmP2PFallbackSender;
  }): Promise<SwarmP2PPeerConnectResult> {
    const result = await connectSwarmP2PPeer({
      session: input.session,
      endpoint: input.endpoint,
      identity: this.identity,
      expectedRemotePeerId: input.targetPeerId,
      expectedRemoteFingerprint: input.endpoint.fingerprint,
      connectTimeoutMs: input.connectTimeoutMs,
      handshakeTimeoutMs: input.handshakeTimeoutMs,
      maxFrameBytes: this.maxFrameBytes,
      maxBufferedBytes: this.options.maxBufferedBytes,
      idleTimeoutMs: this.options.idleTimeoutMs,
      fallbackSender: input.fallbackSender,
    });
    if (result.transport === 'direct') {
      this.registerConnection(result.connection);
    }
    return result;
  }

  public async advertiseEndpointTo(targetPeerId: string): Promise<void> {
    if (!this.session || !this.advertisedEndpoint) {
      return;
    }
    this.advertisedToPeers.add(targetPeerId);
    await this.options.signaling.sendSignal({
      sessionId: this.session.sessionId,
      fromPeerId: this.options.peerId,
      toPeerId: targetPeerId,
      type: 'endpoint',
      payload: this.advertisedEndpoint,
      peerCapability: this.session.peerCapability,
    });
  }

  public async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.unsubscribeSteps?.();
    this.unsubscribeSteps = undefined;

    this.signalAbortController?.abort();
    this.signalAbortController = undefined;
    if (this.signalLoopPromise) {
      await this.signalLoopPromise.catch(() => undefined);
      this.signalLoopPromise = undefined;
    }

    for (const conn of [...this.connectionsByPeerId.values()]) {
      conn.close('worker_bridge_stopped');
    }
    this.connectionsByPeerId.clear();

    await this.server.close();

    if (this.session) {
      await this.options.signaling.leaveSession({
        sessionId: this.session.sessionId,
        peerId: this.options.peerId,
        peerCapability: this.session.peerCapability,
      }).catch(() => undefined);
      this.session = undefined;
    }
  }

  private handleConnection(connection: SwarmP2PConnection): void {
    this.registerConnection(connection);
  }

  private registerConnection(connection: SwarmP2PConnection): void {
    const peerId = connection.remotePeer.peerId;
    const previous = this.connectionsByPeerId.get(peerId);
    if (previous && previous !== connection) {
      previous.close('replaced_by_new_connection');
    }
    this.connectionsByPeerId.set(peerId, connection);
    this.options.onPeerConnected?.(connection.remotePeer);

    connection.onMessage((message) => {
      if (message.type === 'steer') {
        this.counters.steerReceived += 1;
        void Promise.resolve(this.options.onSteer?.(message)).catch((error: unknown) => {
          this.logger.warn(`onSteer handler failed for run ${this.options.runId}: ${error instanceof Error ? error.message : String(error)}`);
        });
        return;
      }
      if (message.type === 'sibling_sync') {
        // Reject sibling coordination frames claiming a different causal parentTaskId.
        if (
          this.options.parentTaskId
          && message.parentTaskId
          && message.parentTaskId !== this.options.parentTaskId
        ) {
          connection.close('parent_task_mismatch');
          return;
        }
        this.counters.siblingSyncReceived += 1;
        void Promise.resolve(this.options.onSiblingSync?.(message)).catch((error: unknown) => {
          this.logger.warn(`onSiblingSync handler failed for run ${this.options.runId}: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
    });

    connection.onClose((reason) => {
      if (this.connectionsByPeerId.get(peerId) === connection) {
        this.connectionsByPeerId.delete(peerId);
      }
      this.options.onPeerDisconnected?.(connection.remotePeer, reason);
    });
  }

  private startSignalListener(session: JoinPeerSessionResult): void {
    const abortController = new AbortController();
    this.signalAbortController = abortController;
    this.signalLoopPromise = this.options.signaling.subscribeSignals({
      sessionId: session.sessionId,
      peerId: this.options.peerId,
      peerCapability: session.peerCapability,
      signal: abortController.signal,
      onFrame: (frame) => {
        void this.handleSignalFrame(frame).catch(() => undefined);
      },
    }).catch(() => undefined);
  }

  private async handleSignalFrame(frame: SwarmPeerSignalFrame): Promise<void> {
    if (this.stopped || !this.session || !this.advertisedEndpoint) {
      return;
    }
    if (frame.type === 'offer') {
      await this.options.signaling.sendSignal({
        sessionId: this.session.sessionId,
        fromPeerId: this.options.peerId,
        toPeerId: frame.fromPeerId,
        type: 'answer',
        payload: {
          accepted: true,
          transport: 'direct-tcp',
          endpoint: this.advertisedEndpoint,
        },
        peerCapability: this.session.peerCapability,
      });
    } else if (
      frame.type === 'endpoint'
      && frame.fromPeerId !== this.options.peerId
      && !this.advertisedToPeers.has(frame.fromPeerId)
    ) {
      await this.advertiseEndpointTo(frame.fromPeerId);
    }
  }
}
