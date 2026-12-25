import {
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
  type KeyObject,
} from 'node:crypto';
import { createConnection, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import {
  createDataPlaneNonce,
  deriveDataPlaneKeys,
  keyForDirection,
  openDataPlaneFrame,
  P2PDataPlaneSecurityError,
  sealDataPlaneFrame,
  type P2PDataPlaneDirection,
  type P2PDataPlaneKeys,
  type SealedDataPlaneFrame,
} from './P2PDataPlaneCrypto';
import type {
  JoinPeerSessionResult,
  SwarmPeerFallbackDescriptor,
  SwarmPeerRole,
  SwarmPeerSignalFrame,
} from './types';

export const DEFAULT_SWARM_P2P_MAX_FRAME_BYTES = 64 * 1024;
export const DEFAULT_SWARM_P2P_CONNECT_TIMEOUT_MS = 2_000;
export const DEFAULT_SWARM_P2P_HANDSHAKE_TIMEOUT_MS = 3_000;
export const DEFAULT_SWARM_P2P_IDLE_TIMEOUT_MS = 60_000;
export const DEFAULT_SWARM_P2P_MAX_BUFFERED_BYTES = 1024 * 1024;
export const DEFAULT_SWARM_P2P_MAX_CONNECTIONS = 64;
const MAX_REMEMBERED_NONCES = 1_024;

const HELLO_TYPE = 'swarm-p2p-hello' as const;
const HELLO_ACK_TYPE = 'swarm-p2p-hello-ack' as const;
const REJECT_TYPE = 'swarm-p2p-reject' as const;
const SEALED_TYPE = 'swarm-p2p-sealed' as const;

export const SWARM_P2P_MESSAGE_TYPES = [
  'stream_delta',
  'steer',
  'sibling_sync',
  'ack',
  'ping',
  'pong',
  'close',
] as const;

export type SwarmP2PMessageType = (typeof SWARM_P2P_MESSAGE_TYPES)[number];
const MESSAGE_TYPE_SET = new Set<string>(SWARM_P2P_MESSAGE_TYPES);
const PEER_ROLE_SET = new Set<string>(['owner', 'superagent', 'worker', 'sibling_worker']);

export interface SwarmPeerIdentity {
  /** Base64 DER SPKI public key (X25519). */
  publicKey: string;
  /** `sha-256:<hex>` digest over the raw SPKI DER public key bytes. */
  fingerprint: string;
  /** Ephemeral X25519 private key — never serialize, transmit, or log. */
  privateKey: KeyObject;
}

export interface SwarmP2PEndpoint {
  host: string;
  port: number;
  protocol: 'tcp';
  fingerprint: string;
  publicKey: string;
}

export interface SwarmP2POfferPayload {
  endpoint?: SwarmP2PEndpoint;
  peerId: string;
  peerRole: SwarmPeerRole;
  fingerprint: string;
  publicKey: string;
}

export interface SwarmP2PAnswerPayload {
  accepted: boolean;
  transport: 'direct-tcp' | 'fallback';
  endpoint?: SwarmP2PEndpoint;
  reason?: string;
}

export interface SwarmP2PMessageEnvelope<TPayload = unknown> {
  id: string;
  type: SwarmP2PMessageType;
  runId: string;
  sessionId: string;
  fromPeerId: string;
  fromRole: SwarmPeerRole;
  sentAt: string;
  refId?: string;
  ownedPaths?: string[];
  parentTaskId?: string;
  payload?: TPayload;
}

export interface SwarmPeerCapabilityExpectedClaims {
  sessionId?: string;
  runId?: string;
  peerId?: string;
  peerRole?: SwarmPeerRole;
  fingerprint?: string;
}

export type SwarmPeerCapabilityCheckResult =
  | {
    valid: true;
    claims: {
      sessionId: string;
      runId: string;
      peerId: string;
      peerRole: SwarmPeerRole;
      fingerprint?: string;
      expiresAt: number;
      webId?: string;
    };
  }
  | { valid: false; reason: string };

export type SwarmPeerCapabilityVerifier = (
  token: string,
  expected: SwarmPeerCapabilityExpectedClaims,
) => SwarmPeerCapabilityCheckResult | Promise<SwarmPeerCapabilityCheckResult>;

export interface AuthenticatedSwarmPeer {
  sessionId: string;
  runId: string;
  peerId: string;
  peerRole: SwarmPeerRole;
  fingerprint: string;
  publicKey: string;
}

export interface SwarmP2PFrameError extends Error {
  code: 'FRAME_TOO_LARGE' | 'INVALID_ENVELOPE' | 'ROLE_NOT_ALLOWED' | 'BACKPRESSURE' | 'CONNECTION_CLOSED';
}

export class SwarmP2PProtocolError extends Error implements SwarmP2PFrameError {
  public constructor(
    public readonly code: SwarmP2PFrameError['code'],
    message: string,
  ) {
    super(message);
    this.name = 'SwarmP2PProtocolError';
  }
}

interface HelloWireFrame {
  type: typeof HELLO_TYPE;
  sessionId: string;
  runId: string;
  peerId: string;
  peerRole: SwarmPeerRole;
  peerCapability: string;
  fingerprint: string;
  publicKey: string;
  nonce: string;
}

interface HelloAckWireFrame {
  type: typeof HELLO_ACK_TYPE;
  sessionId: string;
  runId: string;
  peerId: string;
  peerRole: SwarmPeerRole;
  fingerprint: string;
  publicKey: string;
  nonce: string;
}

interface RejectWireFrame {
  type: typeof REJECT_TYPE;
  reason: string;
}

interface SealedWireFrame {
  type: typeof SEALED_TYPE;
  sealed: SealedDataPlaneFrame;
}

type SwarmP2PWireFrame = HelloWireFrame | HelloAckWireFrame | RejectWireFrame | SealedWireFrame;

/**
 * Generate an ephemeral X25519 peer identity whose fingerprint matches `sha-256:<hex(SPKI)>`.
 */
export function createSwarmPeerIdentity(): SwarmPeerIdentity {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const fingerprint = computePublicKeyFingerprint(spkiDer);
  return {
    publicKey: spkiDer.toString('base64'),
    fingerprint,
    privateKey,
  };
}

/**
 * Compute the canonical `sha-256:<hex>` fingerprint over DER SPKI bytes or base64 encoding.
 */
export function computePublicKeyFingerprint(publicKeySpki: Buffer | string): string {
  const der = Buffer.isBuffer(publicKeySpki)
    ? publicKeySpki
    : Buffer.from(publicKeySpki, 'base64');
  return `sha-256:${createHash('sha256').update(der).digest('hex')}`;
}

function importX25519PublicKey(publicKeyBase64: string): KeyObject {
  const der = Buffer.from(publicKeyBase64, 'base64');
  if (der.byteLength === 0) {
    throw new P2PDataPlaneSecurityError('Peer public key is empty');
  }
  const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'x25519') {
    throw new P2PDataPlaneSecurityError(`Expected x25519 public key, got ${String(key.asymmetricKeyType)}`);
  }
  return key;
}

function deriveEcdhSharedSecret(privateKey: KeyObject, remotePublicKeyBase64: string): Buffer {
  const remotePublicKey = importX25519PublicKey(remotePublicKeyBase64);
  return diffieHellman({ privateKey, publicKey: remotePublicKey });
}

function isValidEndpoint(value: unknown): value is SwarmP2PEndpoint {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return typeof candidate.host === 'string'
    && candidate.host.trim().length > 0
    && typeof candidate.port === 'number'
    && Number.isInteger(candidate.port)
    && candidate.port > 0
    && candidate.port <= 65535
    && candidate.protocol === 'tcp'
    && typeof candidate.fingerprint === 'string'
    && candidate.fingerprint.startsWith('sha-256:')
    && typeof candidate.publicKey === 'string'
    && candidate.publicKey.length > 0;
}

/**
 * Extract a validated direct TCP P2P endpoint from a signaling frame (`endpoint`, `offer`, or `answer`).
 */
export function extractEndpointFromSignal(frame: SwarmPeerSignalFrame): SwarmP2PEndpoint | undefined {
  if (!frame.payload || typeof frame.payload !== 'object' || Array.isArray(frame.payload)) {
    return undefined;
  }
  const payload = frame.payload as Record<string, unknown>;
  if (frame.type === 'endpoint' && isValidEndpoint(payload)) {
    return payload;
  }
  if ((frame.type === 'offer' || frame.type === 'answer') && isValidEndpoint(payload.endpoint)) {
    return payload.endpoint;
  }
  return undefined;
}

function isValidMessageEnvelope(value: unknown): value is SwarmP2PMessageEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const env = value as Record<string, unknown>;
  if (
    typeof env.id !== 'string' || env.id.length === 0
    || typeof env.type !== 'string' || !MESSAGE_TYPE_SET.has(env.type)
    || typeof env.runId !== 'string' || env.runId.length === 0
    || typeof env.sessionId !== 'string' || env.sessionId.length === 0
    || typeof env.fromPeerId !== 'string' || env.fromPeerId.length === 0
    || typeof env.fromRole !== 'string' || !PEER_ROLE_SET.has(env.fromRole)
    || typeof env.sentAt !== 'string' || env.sentAt.length === 0
  ) {
    return false;
  }
  if (env.ownedPaths !== undefined) {
    if (!Array.isArray(env.ownedPaths) || env.ownedPaths.some((p) => typeof p !== 'string')) {
      return false;
    }
  }
  if (env.refId !== undefined && typeof env.refId !== 'string') {
    return false;
  }
  if (env.parentTaskId !== undefined && typeof env.parentTaskId !== 'string') {
    return false;
  }
  return true;
}

function isInboundMessageRoleAllowed(
  localRole: SwarmPeerRole,
  remoteRole: SwarmPeerRole,
  type: SwarmP2PMessageType,
): boolean {
  if (type === 'ack' || type === 'ping' || type === 'pong' || type === 'close') {
    return true;
  }
  if (type === 'stream_delta') {
    // Only a Worker may emit live stream deltas, strictly to owner or superagent.
    return remoteRole === 'worker' && (localRole === 'owner' || localRole === 'superagent');
  }
  if (type === 'steer') {
    // Only owner or superagent may send steering/interrupt frames to a Worker.
    return localRole === 'worker' && (remoteRole === 'owner' || remoteRole === 'superagent');
  }
  if (type === 'sibling_sync') {
    // Strictly peer-to-peer between sibling Workers (local sees remote as `sibling_worker`,
    // or remote Worker replies on the connection where local holds `sibling_worker`).
    return (localRole === 'worker' && remoteRole === 'sibling_worker')
      || (localRole === 'sibling_worker' && remoteRole === 'worker')
      || (localRole === 'sibling_worker' && remoteRole === 'sibling_worker');
  }
  return false;
}

function isOutboundMessageRoleAllowed(
  localRole: SwarmPeerRole,
  remoteRole: SwarmPeerRole,
  type: SwarmP2PMessageType,
): boolean {
  return isInboundMessageRoleAllowed(remoteRole, localRole, type);
}

function splitLines(buffer: string): { lines: string[]; remainder: string } {
  const parts = buffer.split('\n');
  return {
    lines: parts.slice(0, -1).filter((line) => line.length > 0),
    remainder: parts.at(-1) ?? '',
  };
}

function writeWireFrame(socket: Socket, frame: SwarmP2PWireFrame): void {
  socket.write(`${JSON.stringify(frame)}\n`);
}

function parseWireFrame(line: string): SwarmP2PWireFrame | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined;
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.type === HELLO_TYPE || obj.type === HELLO_ACK_TYPE) {
    if (
      typeof obj.sessionId !== 'string'
      || typeof obj.runId !== 'string'
      || typeof obj.peerId !== 'string'
      || typeof obj.peerRole !== 'string' || !PEER_ROLE_SET.has(obj.peerRole)
      || typeof obj.fingerprint !== 'string'
      || typeof obj.publicKey !== 'string'
      || typeof obj.nonce !== 'string'
    ) {
      return undefined;
    }
    if (obj.type === HELLO_TYPE && typeof obj.peerCapability !== 'string') {
      return undefined;
    }
    return obj as unknown as SwarmP2PWireFrame;
  }
  if (obj.type === REJECT_TYPE && typeof obj.reason === 'string') {
    return obj as unknown as RejectWireFrame;
  }
  if (obj.type === SEALED_TYPE && obj.sealed && typeof obj.sealed === 'object') {
    const sealed = obj.sealed as Record<string, unknown>;
    if (
      typeof sealed.sequence === 'number'
      && typeof sealed.nonce === 'string'
      && typeof sealed.ciphertext === 'string'
    ) {
      return obj as unknown as SealedWireFrame;
    }
  }
  return undefined;
}

export interface SwarmP2PConnectionLimits {
  maxFrameBytes?: number;
  maxBufferedBytes?: number;
  idleTimeoutMs?: number;
}

export interface SwarmP2PSendOptions {
  refId?: string;
  ownedPaths?: string[];
  parentTaskId?: string;
  id?: string;
}

/**
 * Authenticated, AES-256-GCM encrypted, bounded message channel between two verified Swarm peers.
 * Reuses `P2PDataPlaneCrypto` (`deriveDataPlaneKeys`, `sealDataPlaneFrame`, `openDataPlaneFrame`).
 */
export class SwarmP2PConnection {
  private readonly maxFrameBytes: number;
  private readonly maxBufferedBytes: number;
  private readonly outboundDirection: P2PDataPlaneDirection;
  private readonly inboundDirection: P2PDataPlaneDirection;
  private outboundSequence = 0;
  private inboundSequence = 0;
  private closed = false;
  private readonly messageListeners = new Set<(message: SwarmP2PMessageEnvelope) => void>();
  private readonly closeListeners = new Set<(reason?: string) => void>();
  private readBuffer = '';
  private bytesSent = 0;
  private bytesReceived = 0;

  public constructor(
    private readonly socket: Socket,
    private readonly side: 'client' | 'server',
    public readonly localPeer: { peerId: string; peerRole: SwarmPeerRole },
    public readonly remotePeer: AuthenticatedSwarmPeer,
    private readonly keys: P2PDataPlaneKeys,
    limits: SwarmP2PConnectionLimits = {},
    initialRemainder = '',
  ) {
    this.maxFrameBytes = limits.maxFrameBytes ?? DEFAULT_SWARM_P2P_MAX_FRAME_BYTES;
    this.maxBufferedBytes = limits.maxBufferedBytes ?? DEFAULT_SWARM_P2P_MAX_BUFFERED_BYTES;
    this.outboundDirection = side === 'client' ? 'client-to-server' : 'server-to-client';
    this.inboundDirection = side === 'client' ? 'server-to-client' : 'client-to-server';

    const idleTimeoutMs = limits.idleTimeoutMs ?? DEFAULT_SWARM_P2P_IDLE_TIMEOUT_MS;
    if (idleTimeoutMs > 0) {
      socket.setTimeout(idleTimeoutMs, () => {
        this.close('idle_timeout');
      });
    }

    socket.on('data', (chunk) => this.handleData(chunk));
    socket.on('error', () => this.handleClosed('socket_error'));
    socket.on('close', () => this.handleClosed('socket_closed'));

    if (initialRemainder.length > 0) {
      this.handleData(Buffer.from(initialRemainder, 'utf8'));
    }
  }

  public get isClosed(): boolean {
    return this.closed || this.socket.destroyed;
  }

  public get stats(): { bytesSent: number; bytesReceived: number; outboundSequence: number; inboundSequence: number } {
    return {
      bytesSent: this.bytesSent,
      bytesReceived: this.bytesReceived,
      outboundSequence: this.outboundSequence,
      inboundSequence: this.inboundSequence,
    };
  }

  public onMessage(listener: (message: SwarmP2PMessageEnvelope) => void): () => void {
    this.messageListeners.add(listener);
    return () => {
      this.messageListeners.delete(listener);
    };
  }

  public onClose(listener: (reason?: string) => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  /**
   * Send an encrypted, role-checked, bounded message envelope directly to the remote peer.
   * Returns `false` if dropped due to backpressure on a live `stream_delta` push.
   */
  public send<TPayload = unknown>(
    type: SwarmP2PMessageType,
    payload?: TPayload,
    options: SwarmP2PSendOptions = {},
  ): boolean {
    if (this.isClosed) {
      throw new SwarmP2PProtocolError('CONNECTION_CLOSED', 'Swarm P2P connection is closed');
    }
    if (!isOutboundMessageRoleAllowed(this.localPeer.peerRole, this.remotePeer.peerRole, type)) {
      throw new SwarmP2PProtocolError(
        'ROLE_NOT_ALLOWED',
        `Peer role ${this.localPeer.peerRole} cannot send ${type} to ${this.remotePeer.peerRole}`,
      );
    }

    if (this.socket.writableLength > this.maxBufferedBytes) {
      if (type === 'stream_delta') {
        return false;
      }
      if (this.socket.writableLength > this.maxBufferedBytes * 2) {
        this.close('backpressure_overflow');
        throw new SwarmP2PProtocolError('BACKPRESSURE', 'Swarm P2P socket buffer limit exceeded');
      }
    }

    const envelope: SwarmP2PMessageEnvelope<TPayload> = {
      id: options.id ?? `msg_${randomBytes(8).toString('base64url')}`,
      type,
      runId: this.remotePeer.runId,
      sessionId: this.remotePeer.sessionId,
      fromPeerId: this.localPeer.peerId,
      fromRole: this.localPeer.peerRole,
      sentAt: new Date().toISOString(),
      ...(options.refId ? { refId: options.refId } : {}),
      ...(options.ownedPaths ? { ownedPaths: options.ownedPaths } : {}),
      ...(options.parentTaskId ? { parentTaskId: options.parentTaskId } : {}),
      ...(payload !== undefined ? { payload } : {}),
    };

    const plaintext = Buffer.from(JSON.stringify(envelope), 'utf8');
    if (plaintext.byteLength > this.maxFrameBytes) {
      throw new SwarmP2PProtocolError(
        'FRAME_TOO_LARGE',
        `Swarm P2P message exceeds ${this.maxFrameBytes} bytes (got ${plaintext.byteLength})`,
      );
    }

    const sealed = sealDataPlaneFrame(
      keyForDirection(this.keys, this.outboundDirection),
      this.remotePeer.sessionId,
      this.outboundDirection,
      this.outboundSequence,
      plaintext,
    );
    this.outboundSequence += 1;

    const line = `${JSON.stringify({ type: SEALED_TYPE, sealed } satisfies SealedWireFrame)}\n`;
    const wireBytes = Buffer.byteLength(line, 'utf8');
    this.bytesSent += wireBytes;
    this.socket.write(line);
    return true;
  }

  public close(reason = 'local_close'): void {
    if (this.closed) {
      return;
    }
    try {
      if (!this.socket.destroyed && this.socket.writable) {
        this.send('close', { reason });
      }
    } catch {
      // Best-effort close frame only.
    }
    this.closed = true;
    this.socket.end();
    this.socket.destroy();
    this.emitClosed(reason);
  }

  private handleData(chunk: Buffer): void {
    if (this.closed) {
      return;
    }
    this.bytesReceived += chunk.byteLength;
    this.readBuffer += chunk.toString('utf8');
    // Sealed base64 + JSON envelope overhead is bounded to ~1.5x plaintext + 512 bytes.
    const maxWireLineBytes = Math.ceil(this.maxFrameBytes * 1.6) + 1024;
    if (Buffer.byteLength(this.readBuffer, 'utf8') > maxWireLineBytes) {
      this.readBuffer = '';
      this.close('frame_too_large');
      return;
    }

    const { lines, remainder } = splitLines(this.readBuffer);
    this.readBuffer = remainder;

    for (const line of lines) {
      if (this.closed) {
        return;
      }
      this.processLine(line);
    }
  }

  private processLine(line: string): void {
    const wire = parseWireFrame(line);
    if (!wire || wire.type !== SEALED_TYPE) {
      this.close('unsealed_or_invalid_frame');
      return;
    }

    let plaintext: Buffer;
    try {
      plaintext = openDataPlaneFrame(
        keyForDirection(this.keys, this.inboundDirection),
        this.remotePeer.sessionId,
        this.inboundDirection,
        wire.sealed,
        this.inboundSequence,
      );
      this.inboundSequence += 1;
    } catch {
      this.close('auth_failed');
      return;
    }

    if (plaintext.byteLength > this.maxFrameBytes) {
      this.close('frame_too_large');
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(plaintext.toString('utf8'));
    } catch {
      this.close('invalid_json');
      return;
    }

    if (!isValidMessageEnvelope(parsed)) {
      this.close('invalid_envelope');
      return;
    }

    // Strict identity, session, run, and role binding (fail closed).
    if (
      parsed.sessionId !== this.remotePeer.sessionId
      || parsed.runId !== this.remotePeer.runId
      || parsed.fromPeerId !== this.remotePeer.peerId
      || parsed.fromRole !== this.remotePeer.peerRole
    ) {
      this.close('identity_mismatch');
      return;
    }

    if (!isInboundMessageRoleAllowed(this.localPeer.peerRole, this.remotePeer.peerRole, parsed.type)) {
      this.close('role_not_allowed');
      return;
    }

    if (parsed.type === 'ping') {
      try {
        this.send('pong', { refId: parsed.id }, { refId: parsed.id });
      } catch {
        // Ignore if closing.
      }
      return;
    }

    if (parsed.type === 'close') {
      this.closed = true;
      this.socket.destroy();
      const reason = parsed.payload && typeof parsed.payload === 'object' && 'reason' in parsed.payload
        ? String((parsed.payload as { reason?: unknown }).reason ?? 'remote_close')
        : 'remote_close';
      this.emitClosed(reason);
      return;
    }

    for (const listener of this.messageListeners) {
      try {
        listener(parsed);
      } catch {
        // Listener errors must not tear down the transport loop.
      }
    }
  }

  private handleClosed(reason: string): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.emitClosed(reason);
  }

  private emitClosed(reason?: string): void {
    for (const listener of this.closeListeners) {
      try {
        listener(reason);
      } catch {
        // Ignore close listener errors.
      }
    }
    this.closeListeners.clear();
    this.messageListeners.clear();
  }
}

export interface SwarmP2PServerOptions extends SwarmP2PConnectionLimits {
  runId: string;
  peerId: string;
  peerRole: SwarmPeerRole;
  identity: SwarmPeerIdentity;
  verifyPeerCapability: SwarmPeerCapabilityVerifier;
  expectedSessionId?: string;
  host?: string;
  port?: number;
  handshakeTimeoutMs?: number;
  maxConnections?: number;
  allowPeer?: (peer: AuthenticatedSwarmPeer) => boolean | Promise<boolean>;
  onConnection: (connection: SwarmP2PConnection) => void;
  onRejected?: (reason: string) => void;
}

/**
 * Direct TCP listener for a Swarm Worker (or Peer) enforcing fail-closed mutual
 * cryptographic handshake before accepting any data-plane frame.
 */
export class SwarmP2PServer {
  private readonly host: string;
  private readonly maxFrameBytes: number;
  private readonly handshakeTimeoutMs: number;
  private readonly maxConnections: number;
  private readonly consumedNonces = new Map<string, true>();
  private readonly connections = new Set<SwarmP2PConnection>();
  private readonly pendingSockets = new Set<Socket>();
  private server?: Server;

  public constructor(private readonly options: SwarmP2PServerOptions) {
    this.host = options.host ?? '127.0.0.1';
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_SWARM_P2P_MAX_FRAME_BYTES;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_SWARM_P2P_HANDSHAKE_TIMEOUT_MS;
    this.maxConnections = options.maxConnections ?? DEFAULT_SWARM_P2P_MAX_CONNECTIONS;
  }

  public async listen(port = this.options.port ?? 0): Promise<AddressInfo> {
    if (this.server) {
      return this.address();
    }
    const server = createServer((socket) => this.handleIncomingSocket(socket));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
      server.listen(port, this.host);
    });
    return this.address();
  }

  public address(): AddressInfo {
    const addr = this.server?.address();
    if (!addr || typeof addr === 'string') {
      throw new Error(`Expected TCP address info, got ${String(addr)}`);
    }
    return addr;
  }

  public endpoint(overrides?: { host?: string; port?: number }): SwarmP2PEndpoint {
    const addr = this.address();
    return {
      host: overrides?.host ?? addr.address,
      port: overrides?.port ?? addr.port,
      protocol: 'tcp',
      fingerprint: this.options.identity.fingerprint,
      publicKey: this.options.identity.publicKey,
    };
  }

  public activeConnections(): SwarmP2PConnection[] {
    return [...this.connections].filter((conn) => !conn.isClosed);
  }

  public async close(): Promise<void> {
    for (const socket of this.pendingSockets) {
      socket.destroy();
    }
    this.pendingSockets.clear();
    for (const conn of [...this.connections]) {
      conn.close('server_shutdown');
    }
    this.connections.clear();
    const server = this.server;
    this.server = undefined;
    if (!server) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }

  private handleIncomingSocket(socket: Socket): void {
    if (this.connections.size + this.pendingSockets.size >= this.maxConnections) {
      this.rejectSocket(socket, 'connection_limit_reached');
      return;
    }

    this.pendingSockets.add(socket);
    let settled = false;
    let buffer = '';

    const cleanup = (): void => {
      clearTimeout(timer);
      this.pendingSockets.delete(socket);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    };

    const fail = (reason: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      this.rejectSocket(socket, reason);
    };

    const timer = setTimeout(() => fail('handshake_timeout'), this.handshakeTimeoutMs);
    timer.unref?.();

    const onError = (): void => {
      if (!settled) {
        settled = true;
        cleanup();
      }
    };
    const onClose = (): void => {
      if (!settled) {
        settled = true;
        cleanup();
      }
    };

    const onData = (chunk: Buffer): void => {
      if (settled) {
        return;
      }
      buffer += chunk.toString('utf8');
      if (Buffer.byteLength(buffer, 'utf8') > Math.max(8192, this.maxFrameBytes)) {
        fail('hello_too_large');
        return;
      }
      const newlineIndex = buffer.indexOf('\n');
      if (newlineIndex < 0) {
        return;
      }
      const firstLine = buffer.slice(0, newlineIndex);
      const remainder = buffer.slice(newlineIndex + 1);
      settled = true;
      cleanup();
      void this.verifyAndAcceptHello(socket, firstLine, remainder);
    };

    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  }

  private async verifyAndAcceptHello(socket: Socket, line: string, remainder: string): Promise<void> {
    const wire = parseWireFrame(line);
    if (!wire || wire.type !== HELLO_TYPE) {
      this.rejectSocket(socket, 'expected_hello');
      return;
    }

    if (wire.runId !== this.options.runId) {
      this.rejectSocket(socket, 'run_mismatch');
      return;
    }
    if (this.options.expectedSessionId && wire.sessionId !== this.options.expectedSessionId) {
      this.rejectSocket(socket, 'session_mismatch');
      return;
    }

    // Bind the declared fingerprint cryptographically to the presented X25519 public key.
    let actualFingerprint: string;
    let sharedSecret: Buffer;
    try {
      actualFingerprint = computePublicKeyFingerprint(wire.publicKey);
      if (actualFingerprint !== wire.fingerprint) {
        this.rejectSocket(socket, 'fingerprint_key_mismatch');
        return;
      }
      sharedSecret = deriveEcdhSharedSecret(this.options.identity.privateKey, wire.publicKey);
    } catch {
      this.rejectSocket(socket, 'invalid_public_key');
      return;
    }

    // Fail-closed capability verification (HMAC-SHA256 + runId + peerId + peerRole + fingerprint + expiry).
    let verification: SwarmPeerCapabilityCheckResult;
    try {
      verification = await this.options.verifyPeerCapability(wire.peerCapability, {
        sessionId: wire.sessionId,
        runId: this.options.runId,
        peerId: wire.peerId,
        peerRole: wire.peerRole,
        fingerprint: wire.fingerprint,
      });
    } catch {
      this.rejectSocket(socket, 'capability_verification_error');
      return;
    }

    if (!verification.valid) {
      this.rejectSocket(socket, `invalid_capability:${verification.reason}`);
      return;
    }

    const { claims } = verification;
    if (
      claims.sessionId !== wire.sessionId
      || claims.runId !== this.options.runId
      || claims.peerId !== wire.peerId
      || claims.peerRole !== wire.peerRole
      || (claims.fingerprint !== undefined && claims.fingerprint !== wire.fingerprint)
    ) {
      this.rejectSocket(socket, 'capability_claim_mismatch');
      return;
    }

    const clientNonce = Buffer.from(wire.nonce, 'base64');
    if (clientNonce.byteLength !== 12) {
      this.rejectSocket(socket, 'invalid_nonce');
      return;
    }

    const nonceKey = `${wire.sessionId}|${wire.nonce}`;
    if (this.consumedNonces.has(nonceKey)) {
      this.rejectSocket(socket, 'replayed_nonce');
      return;
    }
    this.consumedNonces.set(nonceKey, true);
    if (this.consumedNonces.size > MAX_REMEMBERED_NONCES) {
      const oldest = this.consumedNonces.keys().next();
      if (!oldest.done) {
        this.consumedNonces.delete(oldest.value);
      }
    }

    const remotePeer: AuthenticatedSwarmPeer = {
      sessionId: wire.sessionId,
      runId: wire.runId,
      peerId: wire.peerId,
      peerRole: wire.peerRole,
      fingerprint: wire.fingerprint,
      publicKey: wire.publicKey,
    };

    if (this.options.allowPeer) {
      try {
        const allowed = await this.options.allowPeer(remotePeer);
        if (!allowed) {
          this.rejectSocket(socket, 'peer_not_allowed');
          return;
        }
      } catch {
        this.rejectSocket(socket, 'peer_policy_error');
        return;
      }
    }

    const serverNonce = createDataPlaneNonce();
    const keys = deriveDataPlaneKeys(sharedSecret, wire.sessionId, clientNonce, serverNonce);

    if (socket.destroyed) {
      return;
    }

    writeWireFrame(socket, {
      type: HELLO_ACK_TYPE,
      sessionId: wire.sessionId,
      runId: this.options.runId,
      peerId: this.options.peerId,
      peerRole: this.options.peerRole,
      fingerprint: this.options.identity.fingerprint,
      publicKey: this.options.identity.publicKey,
      nonce: serverNonce.toString('base64'),
    });

    const connection = new SwarmP2PConnection(
      socket,
      'server',
      { peerId: this.options.peerId, peerRole: this.options.peerRole },
      remotePeer,
      keys,
      {
        maxFrameBytes: this.maxFrameBytes,
        maxBufferedBytes: this.options.maxBufferedBytes,
        idleTimeoutMs: this.options.idleTimeoutMs,
      },
      remainder,
    );
    this.connections.add(connection);
    connection.onClose(() => {
      this.connections.delete(connection);
    });
    this.options.onConnection(connection);
  }

  private rejectSocket(socket: Socket, reason: string): void {
    this.options.onRejected?.(reason);
    try {
      if (!socket.destroyed && socket.writable) {
        writeWireFrame(socket, { type: REJECT_TYPE, reason });
      }
    } catch {
      // Ignore write failures during fail-closed teardown.
    }
    socket.destroy();
  }
}

export interface SwarmP2PFallbackSender {
  send(message: {
    type: SwarmP2PMessageType;
    runId: string;
    sessionId: string;
    fromPeerId: string;
    fromRole: SwarmPeerRole;
    payload?: unknown;
    refId?: string;
    ownedPaths?: string[];
  }): Promise<unknown> | unknown;
}

export interface ConnectSwarmP2PPeerOptions extends SwarmP2PConnectionLimits {
  session: JoinPeerSessionResult;
  endpoint: SwarmP2PEndpoint;
  identity: SwarmPeerIdentity;
  /** Optional expected remote peerId to pin against impersonation. */
  expectedRemotePeerId?: string;
  /** Optional expected remote fingerprint to pin against MITM. */
  expectedRemoteFingerprint?: string;
  connectTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  /** Optional fallback transport invoked when direct TCP connect fails (e.g. symmetric NAT). */
  fallbackSender?: SwarmP2PFallbackSender;
}

export type SwarmP2PPeerConnectResult =
  | {
    transport: 'direct';
    endpoint: SwarmP2PEndpoint;
    connection: SwarmP2PConnection;
    send: (type: SwarmP2PMessageType, payload?: unknown, options?: SwarmP2PSendOptions) => Promise<boolean>;
    close: (reason?: string) => void;
  }
  | {
    transport: 'fallback';
    fallback: SwarmPeerFallbackDescriptor;
    reason: string;
    send: (type: SwarmP2PMessageType, payload?: unknown, options?: SwarmP2PSendOptions) => Promise<boolean>;
    close: () => void;
  };

/**
 * Connect directly to a Worker/Peer's encrypted TCP P2P endpoint, performing mutual
 * X25519 + capability handshake. Security rejections ALWAYS fail closed; unreachable
 * endpoints / NAT connect timeouts cleanly fall back to `session.fallback`.
 */
export async function connectSwarmP2PPeer(
  options: ConnectSwarmP2PPeerOptions,
): Promise<SwarmP2PPeerConnectResult> {
  const { session, endpoint, identity } = options;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_SWARM_P2P_CONNECT_TIMEOUT_MS;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_SWARM_P2P_HANDSHAKE_TIMEOUT_MS;

  try {
    const connection = await openDirectEncryptedConnection({
      session,
      endpoint,
      identity,
      expectedRemotePeerId: options.expectedRemotePeerId,
      expectedRemoteFingerprint: options.expectedRemoteFingerprint ?? endpoint.fingerprint,
      connectTimeoutMs,
      handshakeTimeoutMs,
      maxFrameBytes: options.maxFrameBytes,
      maxBufferedBytes: options.maxBufferedBytes,
      idleTimeoutMs: options.idleTimeoutMs,
    });

    return {
      transport: 'direct',
      endpoint,
      connection,
      send: async (type, payload, sendOptions) => connection.send(type, payload, sendOptions),
      close: (reason) => connection.close(reason),
    };
  } catch (error) {
    // NEVER silently downgrade a security/auth rejection to HTTP fallback!
    if (error instanceof P2PDataPlaneSecurityError) {
      throw error;
    }

    const reason = error instanceof Error ? error.message : String(error);
    return {
      transport: 'fallback',
      fallback: session.fallback,
      reason,
      send: async (type, payload, sendOptions) => {
        if (!options.fallbackSender) {
          throw new Error(`Direct P2P failed (${reason}) and no fallbackSender is configured for ${session.fallback.kind}`);
        }
        await options.fallbackSender.send({
          type,
          runId: session.runId,
          sessionId: session.sessionId,
          fromPeerId: session.peerId,
          fromRole: session.peerRole,
          payload,
          ...(sendOptions?.refId ? { refId: sendOptions.refId } : {}),
          ...(sendOptions?.ownedPaths ? { ownedPaths: sendOptions.ownedPaths } : {}),
        });
        return true;
      },
      close: () => undefined,
    };
  }
}

async function openDirectEncryptedConnection(input: {
  session: JoinPeerSessionResult;
  endpoint: SwarmP2PEndpoint;
  identity: SwarmPeerIdentity;
  expectedRemotePeerId?: string;
  expectedRemoteFingerprint?: string;
  connectTimeoutMs: number;
  handshakeTimeoutMs: number;
  maxFrameBytes?: number;
  maxBufferedBytes?: number;
  idleTimeoutMs?: number;
}): Promise<SwarmP2PConnection> {
  const { session, endpoint, identity } = input;
  const socket = await connectTcpWithTimeout(endpoint.host, endpoint.port, input.connectTimeoutMs);
  const clientNonce = createDataPlaneNonce();

  try {
    writeWireFrame(socket, {
      type: HELLO_TYPE,
      sessionId: session.sessionId,
      runId: session.runId,
      peerId: session.peerId,
      peerRole: session.peerRole,
      peerCapability: session.peerCapability,
      fingerprint: identity.fingerprint,
      publicKey: identity.publicKey,
      nonce: clientNonce.toString('base64'),
    });

    const { line, remainder } = await readFirstLineWithTimeout(
      socket,
      input.handshakeTimeoutMs,
      Math.max(8192, input.maxFrameBytes ?? DEFAULT_SWARM_P2P_MAX_FRAME_BYTES),
    );
    const wire = parseWireFrame(line);
    if (!wire) {
      throw new P2PDataPlaneSecurityError('Invalid handshake response from P2P peer');
    }
    if (wire.type === REJECT_TYPE) {
      throw new P2PDataPlaneSecurityError(`P2P peer rejected handshake: ${wire.reason}`);
    }
    if (wire.type !== HELLO_ACK_TYPE) {
      throw new P2PDataPlaneSecurityError(`Unexpected P2P handshake frame: ${wire.type}`);
    }
    if (wire.sessionId !== session.sessionId || wire.runId !== session.runId) {
      throw new P2PDataPlaneSecurityError('P2P peer session/run mismatch in handshake ack');
    }
    if (input.expectedRemotePeerId && wire.peerId !== input.expectedRemotePeerId) {
      throw new P2PDataPlaneSecurityError('P2P peer id mismatch in handshake ack');
    }

    const actualFingerprint = computePublicKeyFingerprint(wire.publicKey);
    if (actualFingerprint !== wire.fingerprint) {
      throw new P2PDataPlaneSecurityError('P2P peer fingerprint does not match presented public key');
    }
    if (input.expectedRemoteFingerprint && wire.fingerprint !== input.expectedRemoteFingerprint) {
      throw new P2PDataPlaneSecurityError('P2P peer fingerprint does not match expected signaling fingerprint');
    }

    const serverNonce = Buffer.from(wire.nonce, 'base64');
    if (serverNonce.byteLength !== 12) {
      throw new P2PDataPlaneSecurityError('P2P peer returned an invalid nonce');
    }

    const sharedSecret = deriveEcdhSharedSecret(identity.privateKey, wire.publicKey);
    const keys = deriveDataPlaneKeys(sharedSecret, session.sessionId, clientNonce, serverNonce);

    const remotePeer: AuthenticatedSwarmPeer = {
      sessionId: wire.sessionId,
      runId: wire.runId,
      peerId: wire.peerId,
      peerRole: wire.peerRole,
      fingerprint: wire.fingerprint,
      publicKey: wire.publicKey,
    };

    return new SwarmP2PConnection(
      socket,
      'client',
      { peerId: session.peerId, peerRole: session.peerRole },
      remotePeer,
      keys,
      {
        maxFrameBytes: input.maxFrameBytes,
        maxBufferedBytes: input.maxBufferedBytes,
        idleTimeoutMs: input.idleTimeoutMs,
      },
      remainder,
    );
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

function connectTcpWithTimeout(host: string, port: number, timeoutMs: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port });
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off('connect', onConnect);
      socket.off('error', onError);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(new Error(`TCP P2P connect to ${host}:${port} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    const onConnect = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };

    const onError = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(error);
    };

    socket.once('connect', onConnect);
    socket.once('error', onError);
  });
}

function readFirstLineWithTimeout(
  socket: Socket,
  timeoutMs: number,
  maxBytes: number,
): Promise<{ line: string; remainder: string }> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    };

    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const timer = setTimeout(() => {
      fail(new Error(`P2P handshake timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString('utf8');
      if (Buffer.byteLength(buffer, 'utf8') > maxBytes) {
        fail(new P2PDataPlaneSecurityError('P2P handshake response exceeded size limit'));
        return;
      }
      const newlineIndex = buffer.indexOf('\n');
      if (newlineIndex >= 0) {
        settled = true;
        cleanup();
        resolve({
          line: buffer.slice(0, newlineIndex),
          remainder: buffer.slice(newlineIndex + 1),
        });
      }
    };

    const onError = (error: Error): void => fail(error);
    const onClose = (): void => fail(new P2PDataPlaneSecurityError('P2P socket closed before handshake completed'));

    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}
