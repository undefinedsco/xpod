import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { getLoggerFor } from 'global-logger-factory';
import {
  createDataPlaneSecret,
  decodeDataPlaneSecret,
} from '../../edge/reachability/P2PDataPlaneCrypto';
import type { P2PSessionOwner } from '../../edge/reachability/types';
import { isSolidAuth, type AuthContext, type SolidAuthContext } from '../auth/AuthContext';
import type { StoreContext } from '../chatkit/store';
import type { TaskRecordData, TaskStore } from '../tasks/store';
import { readCausalChain } from './CausalChain';
import { LOCAL_WORKER_MESSAGE_PATH } from './LocalWorkerMessageTransport';
import { RunStatus } from './schema';
import type { RunRecordData, RunStore } from './store';

export const DEFAULT_MAX_SIGNAL_PAYLOAD_BYTES = 16 * 1024;
export const DEFAULT_MAX_BUFFERED_SIGNALS_PER_PEER = 64;
export const DEFAULT_MAX_ACTIVE_PEER_SESSIONS = 1024;
export const DEFAULT_PEER_SESSION_TTL_MS = 120_000;
export const DEFAULT_MAX_ANCESTOR_DEPTH = 12;

export const SWARM_PEER_SIGNAL_TYPES = ['offer', 'answer', 'ice', 'endpoint', 'bye'] as const;
export type SwarmPeerSignalType = (typeof SWARM_PEER_SIGNAL_TYPES)[number];

export type SwarmPeerRole = 'owner' | 'superagent' | 'worker' | 'sibling_worker';

export type SwarmPeerFallbackDescriptor =
  | { kind: 'local-worker-message'; path: string }
  | { kind: 'frp'; hint?: string };

export interface SwarmPeerCapabilityClaims {
  sessionId: string;
  webId: string;
  runId: string;
  peerId: string;
  peerRole: SwarmPeerRole;
  fingerprint?: string;
  expiresAt: number;
}

export interface SwarmPeerCapabilityVerificationExpected {
  sessionId?: string;
  webId?: string;
  runId?: string;
  peerId?: string;
  peerRole?: SwarmPeerRole;
  fingerprint?: string;
  nowMs?: number;
}

export type SwarmPeerCapabilityVerificationResult =
  | { valid: true; claims: SwarmPeerCapabilityClaims }
  | { valid: false; reason: string };

export interface SwarmPeerInfo {
  peerId: string;
  peerRole: SwarmPeerRole;
  fingerprint?: string;
  publicKey?: string;
  joinedAt: string;
}

export interface SwarmPeerSignalFrame {
  seq: number;
  sessionId: string;
  runId: string;
  fromPeerId: string;
  fromRole: SwarmPeerRole;
  toPeerId: string;
  type: SwarmPeerSignalType;
  payload: unknown;
  at: string;
}

export interface OwnerInterventionEvent {
  webId: string;
  runId: string;
  taskId?: string;
  parentTaskId?: string;
  sessionId: string;
  at: string;
}

export type ReadOnlyRunStore = Pick<RunStore<StoreContext>, 'loadRun' | 'loadCommittedRun' | 'getPodBaseUrl'>;
export type ReadOnlyTaskStore = Pick<TaskStore<StoreContext>, 'loadTask' | 'loadCommittedTask'>;

export interface SwarmPeerSignalingServiceOptions {
  /** Strictly read-only Run store handle: signaling MUST NEVER write to Pod RDF. */
  runStore: ReadOnlyRunStore;
  /** Optional read-only Task store handle for parent/ancestor and sibling checks. */
  taskStore?: ReadOnlyTaskStore;
  /** Optional override to resolve the authoritative owner WebID for a Run. */
  resolveRunOwnerWebId?: (
    run: RunRecordData,
    task: TaskRecordData | undefined,
    context: StoreContext,
  ) => Promise<string | undefined> | string | undefined;
  /** HMAC signing secret (base64 32-byte key from `createDataPlaneSecret()`, or raw Buffer). */
  capabilitySecret?: string | Buffer;
  /** Optional fallback descriptor factory/override (defaults to local-worker-message). */
  fallback?: SwarmPeerFallbackDescriptor | ((runId: string) => SwarmPeerFallbackDescriptor);
  /** Called whenever a human Solid owner opens/joins a signaling session to a Worker Run. */
  onOwnerIntervention?: (event: OwnerInterventionEvent) => void | Promise<void>;
  /** Clock override for tests. */
  now?: () => Date;
  /** Id generator override for tests. */
  randomId?: () => string;
  /** Max serialized payload size per signaling frame in bytes (default: 16 KiB). */
  maxPayloadBytes?: number;
  /** Max queued frames per peer inbox (default: 64). */
  maxBufferedSignalsPerPeer?: number;
  /** Max concurrent active signaling sessions (default: 1024). */
  maxActiveSessions?: number;
  /** Session idle TTL & peer capability lifetime in milliseconds (default: 120s). */
  sessionTtlMs?: number;
}

export interface JoinPeerSessionInput {
  runId: string;
  peerId: string;
  sessionId?: string;
  /** Create a distinct session even if another active session exists for this `(owner, runId)`. */
  createNew?: boolean;
  fingerprint?: string;
  publicKey?: string;
  auth?: AuthContext;
  context?: StoreContext;
}

export interface JoinPeerSessionResult {
  sessionId: string;
  runId: string;
  peerId: string;
  peerRole: SwarmPeerRole;
  peerCapability: string;
  expiresAt: string;
  peers: SwarmPeerInfo[];
  fallback: SwarmPeerFallbackDescriptor;
}

export interface SendPeerSignalInput {
  runId: string;
  sessionId: string;
  fromPeerId: string;
  toPeerId: string;
  type: SwarmPeerSignalType;
  payload: unknown;
  auth?: AuthContext;
  peerCapability?: string;
}

export interface DrainPeerSignalsInput {
  runId: string;
  sessionId: string;
  peerId: string;
  after?: number;
  auth?: AuthContext;
  peerCapability?: string;
}

export interface DrainPeerSignalsResult {
  sessionId: string;
  runId: string;
  peerId: string;
  nextCursor: number;
  signals: SwarmPeerSignalFrame[];
  peers: SwarmPeerInfo[];
  fallback: SwarmPeerFallbackDescriptor;
}

export interface LeavePeerSessionInput {
  runId: string;
  sessionId: string;
  peerId: string;
  auth?: AuthContext;
  peerCapability?: string;
}

export interface LeavePeerSessionResult {
  sessionId: string;
  runId: string;
  peerId: string;
  closed: boolean;
  notifiedPeers: string[];
}

export interface SignalSubscriptionHandle {
  initialSignals: SwarmPeerSignalFrame[];
  unsubscribe: () => void;
}

export class SwarmPeerSignalingError extends Error {
  public constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SwarmPeerSignalingError';
  }
}

const TERMINAL_RUN_STATUSES = new Set<string>([
  RunStatus.COMPLETED,
  RunStatus.FAILED,
  RunStatus.CANCELLED,
]);

const SIGNAL_TYPE_SET = new Set<string>(SWARM_PEER_SIGNAL_TYPES);

/**
 * Normalize an HMAC capability signing secret, reusing the 32-byte key convention
 * from `P2PDataPlaneCrypto`.
 */
function normalizeCapabilitySecret(secret: Buffer | string): Buffer {
  if (Buffer.isBuffer(secret)) {
    if (secret.byteLength < 16) {
      throw new Error('Peer capability signing secret must be at least 16 bytes');
    }
    return secret;
  }
  if (typeof secret !== 'string' || secret.trim().length === 0) {
    throw new Error('Peer capability signing secret is required');
  }
  try {
    return decodeDataPlaneSecret(secret);
  } catch {
    const raw = Buffer.from(secret, 'utf8');
    if (raw.byteLength < 16) {
      throw new Error('Peer capability signing secret must be at least 16 bytes');
    }
    return raw;
  }
}

function encodeBase64Url(data: Buffer | string): string {
  return Buffer.from(data).toString('base64url');
}

/**
 * Mint a compact HMAC-SHA256 signed capability token bound to a specific peer,
 * session, run, role, optional transport fingerprint, and expiration timestamp.
 */
export function signPeerCapability(
  claims: SwarmPeerCapabilityClaims,
  secret: Buffer | string,
): string {
  const key = normalizeCapabilitySecret(secret);
  const payload = encodeBase64Url(JSON.stringify(claims));
  const signature = createHmac('sha256', key).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

/**
 * Cryptographically verify a signed peer capability token and check expiry and
 * optional expected claim bindings.
 */
export function verifyPeerCapability(
  token: string,
  secret: Buffer | string,
  expected: SwarmPeerCapabilityVerificationExpected = {},
): SwarmPeerCapabilityVerificationResult {
  if (typeof token !== 'string' || token.trim().length === 0) {
    return { valid: false, reason: 'missing_token' };
  }
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { valid: false, reason: 'malformed_token' };
  }
  const [payloadB64, sigB64] = parts;

  let key: Buffer;
  try {
    key = normalizeCapabilitySecret(secret);
  } catch {
    return { valid: false, reason: 'invalid_secret' };
  }

  const expectedSig = createHmac('sha256', key).update(payloadB64).digest();
  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(sigB64, 'base64url');
  } catch {
    return { valid: false, reason: 'malformed_signature' };
  }
  if (actualSig.byteLength !== expectedSig.byteLength || !timingSafeEqual(actualSig, expectedSig)) {
    return { valid: false, reason: 'invalid_signature' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { valid: false, reason: 'malformed_payload' };
  }
  if (!isValidCapabilityClaims(parsed)) {
    return { valid: false, reason: 'invalid_claims' };
  }

  const nowMs = expected.nowMs ?? Date.now();
  if (parsed.expiresAt <= nowMs) {
    return { valid: false, reason: 'expired' };
  }

  if (expected.sessionId !== undefined && parsed.sessionId !== expected.sessionId) {
    return { valid: false, reason: 'session_mismatch' };
  }
  if (expected.webId !== undefined && parsed.webId !== expected.webId) {
    return { valid: false, reason: 'webid_mismatch' };
  }
  if (expected.runId !== undefined && parsed.runId !== expected.runId) {
    return { valid: false, reason: 'run_mismatch' };
  }
  if (expected.peerId !== undefined && parsed.peerId !== expected.peerId) {
    return { valid: false, reason: 'peer_mismatch' };
  }
  if (expected.peerRole !== undefined && parsed.peerRole !== expected.peerRole) {
    return { valid: false, reason: 'role_mismatch' };
  }
  if (expected.fingerprint !== undefined && parsed.fingerprint !== expected.fingerprint) {
    return { valid: false, reason: 'fingerprint_mismatch' };
  }

  return { valid: true, claims: parsed };
}

interface InternalPeerState {
  info: SwarmPeerInfo;
  ownerWebId: string;
  inbox: SwarmPeerSignalFrame[];
  listeners: Set<(frame: SwarmPeerSignalFrame) => void>;
  closeListeners: Set<() => void>;
}

interface InternalPeerSession {
  sessionId: string;
  runId: string;
  taskId?: string;
  parentTaskId?: string;
  owner: P2PSessionOwner;
  createdAtMs: number;
  lastActivityMs: number;
  expiresAtMs: number;
  nextSeq: number;
  peers: Map<string, InternalPeerState>;
  /** Peer inboxes retained briefly after a peer leaves so remaining peers can still read `bye`. */
  leftPeers: Set<string>;
}

/**
 * Pure signaling-only, bounded, in-memory P2P coordination plane covering:
 * - Direct human `owner ↔ worker` steering sessions
 * - Swarm `superagent ↔ worker` and `sibling_worker ↔ sibling_worker` collaboration
 *
 * Guarantees:
 * - Zero Pod RDF writes (strictly read-only store handles)
 * - Zero data-plane relay (small SDP/ICE/endpoint/bye signaling frames only)
 * - Short-lived HMAC-signed peer capabilities bound to transport fingerprints
 * - Strict fail-closed admission & bounded queues/payloads/sessions/TTL
 */
export class SwarmPeerSignalingService {
  private readonly logger = getLoggerFor('SwarmPeerSignalingService');
  private readonly now: () => Date;
  private readonly randomId: () => string;
  private readonly signingSecret: Buffer;
  private readonly maxPayloadBytes: number;
  private readonly maxBufferedSignalsPerPeer: number;
  private readonly maxActiveSessions: number;
  private readonly sessionTtlMs: number;
  private readonly sessions = new Map<string, InternalPeerSession>();
  private readonly runSessionIndex = new Map<string, string>();

  public constructor(private readonly options: SwarmPeerSignalingServiceOptions) {
    this.now = options.now ?? (() => new Date());
    this.randomId = options.randomId ?? (() => randomBytes(12).toString('base64url'));
    this.signingSecret = normalizeCapabilitySecret(options.capabilitySecret ?? createDataPlaneSecret());
    this.maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_SIGNAL_PAYLOAD_BYTES;
    this.maxBufferedSignalsPerPeer = options.maxBufferedSignalsPerPeer ?? DEFAULT_MAX_BUFFERED_SIGNALS_PER_PEER;
    this.maxActiveSessions = options.maxActiveSessions ?? DEFAULT_MAX_ACTIVE_PEER_SESSIONS;
    this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_PEER_SESSION_TTL_MS;
  }

  /**
   * Verify a capability minted by this signaling service instance.
   */
  public verifyPeerCapability(
    token: string,
    expected: SwarmPeerCapabilityVerificationExpected = {},
  ): SwarmPeerCapabilityVerificationResult {
    return verifyPeerCapability(token, this.signingSecret, {
      ...expected,
      nowMs: expected.nowMs ?? this.now().getTime(),
    });
  }

  /**
   * Admit an authorized peer into a signaling session for `runId` and mint a
   * short-lived scoped peer capability bound to `peerId` and optional `fingerprint`.
   */
  public async joinSession(input: JoinPeerSessionInput): Promise<JoinPeerSessionResult> {
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    this.evictExpiredSessions(nowMs);

    const runId = normalizeIdentifier(input.runId, 'runId', 512);
    const peerId = normalizeIdentifier(input.peerId, 'peerId', 128);
    const fingerprint = normalizeOptionalString(input.fingerprint, 'fingerprint', 256);
    const publicKey = normalizeOptionalString(input.publicKey, 'publicKey', 512);
    const requestedSessionId = input.sessionId !== undefined
      ? normalizeIdentifier(input.sessionId, 'sessionId', 128)
      : undefined;

    const auth = requireSolidAuth(input.auth);
    const storeContext: StoreContext = input.context ?? { userId: auth.webId, auth };

    // 1. Read authoritative target Run (read-only).
    const run = await this.loadRunReadOnly(runId, storeContext);
    if (!run) {
      throw new SwarmPeerSignalingError(404, 'RUN_NOT_FOUND', `Run not found: ${runId}`);
    }
    if (TERMINAL_RUN_STATUSES.has(run.status)) {
      this.evictSessionsForRun(runId);
      throw new SwarmPeerSignalingError(409, 'RUN_TERMINAL', `Run ${runId} is already terminal (${run.status})`);
    }

    // 2. Read optional target Task (read-only).
    const task = run.task ? await this.loadTaskReadOnly(run.task, storeContext) : undefined;

    // 3. Resolve authoritative owner WebID (fail closed if missing or mismatched).
    const runOwnerWebId = await this.resolveOwnerWebId(run, task, storeContext);
    if (!runOwnerWebId || auth.webId !== runOwnerWebId) {
      throw new SwarmPeerSignalingError(403, 'FORBIDDEN', 'Caller is not authorized for this Run');
    }

    // 4. Determine peerRole (fail closed).
    const peerRole = await this.authorizePeerRole({
      auth,
      targetRunId: runId,
      targetRun: run,
      targetTask: task,
      runOwnerWebId,
      context: storeContext,
    });

    // 5. Find or create signaling session.
    const parentTaskId = extractParentTaskId(run, task);
    const session = this.resolveOrCreateSession({
      runId,
      taskId: run.task,
      parentTaskId,
      ownerWebId: runOwnerWebId,
      requestedSessionId,
      createNew: input.createNew === true,
      nowMs,
    });

    const existingPeer = session.peers.get(peerId);
    if (existingPeer && existingPeer.ownerWebId !== auth.webId) {
      throw new SwarmPeerSignalingError(403, 'FORBIDDEN', 'Peer identity is bound to another owner');
    }

    session.lastActivityMs = nowMs;
    session.expiresAtMs = nowMs + this.sessionTtlMs;

    const peerInfo: SwarmPeerInfo = {
      peerId,
      peerRole,
      ...(fingerprint ? { fingerprint } : {}),
      ...(publicKey ? { publicKey } : {}),
      joinedAt: nowDate.toISOString(),
    };

    if (existingPeer) {
      existingPeer.info = peerInfo;
    } else {
      session.peers.set(peerId, {
        info: peerInfo,
        ownerWebId: auth.webId,
        inbox: [],
        listeners: new Set(),
        closeListeners: new Set(),
      });
    }
    session.leftPeers.delete(peerId);

    const capabilityExpiresAtMs = nowMs + this.sessionTtlMs;
    const peerCapability = signPeerCapability(
      {
        sessionId: session.sessionId,
        webId: auth.webId,
        runId,
        peerId,
        peerRole,
        ...(fingerprint ? { fingerprint } : {}),
        expiresAt: capabilityExpiresAtMs,
      },
      this.signingSecret,
    );

    const at = nowDate.toISOString();
    // Structured audit log (zero secrets, tokens, or capabilities).
    this.logger.info(
      JSON.stringify({
        event: 'swarm_p2p_peer_joined',
        sessionId: session.sessionId,
        runId,
        peerId,
        peerRole,
        hasFingerprint: Boolean(fingerprint),
        at,
      }),
    );

    if (peerRole === 'owner' && this.options.onOwnerIntervention) {
      await Promise.resolve(
        this.options.onOwnerIntervention({
          webId: auth.webId,
          runId,
          ...(run.task ? { taskId: run.task } : {}),
          ...(parentTaskId ? { parentTaskId } : {}),
          sessionId: session.sessionId,
          at,
        }),
      ).catch((error: unknown) => {
        this.logger.warn(`onOwnerIntervention callback failed for run ${runId}: ${error instanceof Error ? error.message : String(error)}`);
      });
    }

    return {
      sessionId: session.sessionId,
      runId,
      peerId,
      peerRole,
      peerCapability,
      expiresAt: new Date(capabilityExpiresAtMs).toISOString(),
      peers: this.listPeerInfos(session),
      fallback: this.resolveFallback(runId),
    };
  }

  /**
   * Forward a bounded signaling frame (`offer`, `answer`, `ice`, `endpoint`, `bye`)
   * from one session member to another. Zero data-plane relay, zero Pod writes.
   */
  public sendSignal(input: SendPeerSignalInput): SwarmPeerSignalFrame {
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    this.evictExpiredSessions(nowMs);

    const session = this.requireActiveSession(input.runId, input.sessionId, nowMs);
    const fromPeerId = normalizeIdentifier(input.fromPeerId, 'fromPeerId', 128);
    const toPeerId = normalizeIdentifier(input.toPeerId, 'toPeerId', 128);

    if (!SIGNAL_TYPE_SET.has(input.type)) {
      throw new SwarmPeerSignalingError(
        400,
        'INVALID_SIGNAL_TYPE',
        `Signal type must be one of: ${SWARM_PEER_SIGNAL_TYPES.join(', ')}`,
      );
    }

    const fromPeer = this.authenticateSessionMember(session, fromPeerId, input.auth, input.peerCapability, nowMs);
    const toPeer = session.peers.get(toPeerId);
    if (!toPeer) {
      throw new SwarmPeerSignalingError(404, 'PEER_NOT_FOUND', `Target peer ${toPeerId} is not in session ${session.sessionId}`);
    }

    const payloadBytes = measureSerializedBytes(input.payload);
    if (payloadBytes > this.maxPayloadBytes) {
      throw new SwarmPeerSignalingError(
        413,
        'SIGNAL_PAYLOAD_TOO_LARGE',
        `Signal payload exceeds limit of ${this.maxPayloadBytes} bytes (got ${payloadBytes})`,
      );
    }

    if (toPeer.inbox.length >= this.maxBufferedSignalsPerPeer) {
      throw new SwarmPeerSignalingError(
        429,
        'SIGNAL_QUEUE_OVERFLOW',
        `Target peer ${toPeerId} inbox is full (limit ${this.maxBufferedSignalsPerPeer})`,
      );
    }

    session.lastActivityMs = nowMs;
    session.expiresAtMs = nowMs + this.sessionTtlMs;

    const frame: SwarmPeerSignalFrame = {
      seq: session.nextSeq++,
      sessionId: session.sessionId,
      runId: session.runId,
      fromPeerId,
      fromRole: fromPeer.info.peerRole,
      toPeerId,
      type: input.type,
      payload: input.payload ?? null,
      at: nowDate.toISOString(),
    };

    this.deliverFrame(toPeer, frame);
    return frame;
  }

  /**
   * Drain pending signaling frames addressed to `peerId` with `seq > after`.
   */
  public drainSignals(input: DrainPeerSignalsInput): DrainPeerSignalsResult {
    const nowMs = this.now().getTime();
    this.evictExpiredSessions(nowMs);

    const session = this.requireActiveSession(input.runId, input.sessionId, nowMs);
    const peerId = normalizeIdentifier(input.peerId, 'peerId', 128);
    const peer = this.authenticateSessionMember(session, peerId, input.auth, input.peerCapability, nowMs);

    const after = typeof input.after === 'number' && Number.isFinite(input.after) && input.after >= 0
      ? Math.floor(input.after)
      : 0;

    session.lastActivityMs = nowMs;
    session.expiresAtMs = nowMs + this.sessionTtlMs;

    const signals = peer.inbox.filter((frame) => frame.seq > after);
    // Drop acknowledged frames <= after as well as drained ones so the bounded inbox frees up.
    peer.inbox = [];
    const nextCursor = signals.length > 0
      ? signals[signals.length - 1].seq
      : after;

    return {
      sessionId: session.sessionId,
      runId: session.runId,
      peerId,
      nextCursor,
      signals,
      peers: this.listPeerInfos(session),
      fallback: this.resolveFallback(session.runId),
    };
  }

  /**
   * Subscribe to live signaling frames for `peerId` (used by SSE transport).
   * Flushes any buffered frames with `seq > after` and invokes `onFrame` on push.
   */
  public subscribeSignals(
    input: DrainPeerSignalsInput,
    onFrame: (frame: SwarmPeerSignalFrame) => void,
    onClose?: () => void,
  ): SignalSubscriptionHandle {
    const nowMs = this.now().getTime();
    this.evictExpiredSessions(nowMs);

    const session = this.requireActiveSession(input.runId, input.sessionId, nowMs);
    const peerId = normalizeIdentifier(input.peerId, 'peerId', 128);
    const peer = this.authenticateSessionMember(session, peerId, input.auth, input.peerCapability, nowMs);

    const after = typeof input.after === 'number' && Number.isFinite(input.after) && input.after >= 0
      ? Math.floor(input.after)
      : 0;

    session.lastActivityMs = nowMs;
    session.expiresAtMs = nowMs + this.sessionTtlMs;

    const initialSignals = peer.inbox.filter((frame) => frame.seq > after);
    peer.inbox = [];

    peer.listeners.add(onFrame);
    if (onClose) {
      peer.closeListeners.add(onClose);
    }

    return {
      initialSignals,
      unsubscribe: () => {
        peer.listeners.delete(onFrame);
        if (onClose) {
          peer.closeListeners.delete(onClose);
        }
      },
    };
  }

  /**
   * Leave/close a peer's membership in a signaling session and broadcast `bye`
   * to any remaining peers.
   */
  public leaveSession(input: LeavePeerSessionInput): LeavePeerSessionResult {
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    this.evictExpiredSessions(nowMs);

    const session = this.requireActiveSession(input.runId, input.sessionId, nowMs);
    const peerId = normalizeIdentifier(input.peerId, 'peerId', 128);
    const peer = this.authenticateSessionMember(session, peerId, input.auth, input.peerCapability, nowMs);

    const notifiedPeers: string[] = [];
    for (const [otherId, otherPeer] of session.peers.entries()) {
      if (otherId === peerId) continue;
      const byeFrame: SwarmPeerSignalFrame = {
        seq: session.nextSeq++,
        sessionId: session.sessionId,
        runId: session.runId,
        fromPeerId: peerId,
        fromRole: peer.info.peerRole,
        toPeerId: otherId,
        type: 'bye',
        payload: { reason: 'peer_left' },
        at: nowDate.toISOString(),
      };
      if (otherPeer.inbox.length < this.maxBufferedSignalsPerPeer || otherPeer.listeners.size > 0) {
        this.deliverFrame(otherPeer, byeFrame);
        notifiedPeers.push(otherId);
      }
    }

    for (const closeListener of peer.closeListeners) {
      closeListener();
    }
    peer.listeners.clear();
    peer.closeListeners.clear();
    session.peers.delete(peerId);
    session.leftPeers.add(peerId);

    const closed = session.peers.size === 0;
    if (closed) {
      this.deleteSession(session);
    }

    this.logger.info(
      JSON.stringify({
        event: 'swarm_p2p_peer_left',
        sessionId: session.sessionId,
        runId: session.runId,
        peerId,
        closed,
        at: nowDate.toISOString(),
      }),
    );

    return {
      sessionId: session.sessionId,
      runId: session.runId,
      peerId,
      closed,
      notifiedPeers,
    };
  }

  /**
   * Auto-evict signaling sessions belonging to a Run that has terminated.
   */
  public evictSessionsForRun(runId: string): number {
    let removed = 0;
    for (const session of [...this.sessions.values()]) {
      if (session.runId === runId) {
        this.deleteSession(session);
        removed += 1;
      }
    }
    return removed;
  }

  /**
   * Evict all idle/expired signaling sessions immediately.
   */
  public evictExpiredSessions(nowMs = this.now().getTime()): number {
    let removed = 0;
    for (const session of [...this.sessions.values()]) {
      if (session.expiresAtMs <= nowMs) {
        this.deleteSession(session);
        removed += 1;
      }
    }
    return removed;
  }

  public get activeSessionCount(): number {
    this.evictExpiredSessions();
    return this.sessions.size;
  }

  public listSessionPeers(runId: string, sessionId: string): SwarmPeerInfo[] {
    const session = this.requireActiveSession(runId, sessionId, this.now().getTime());
    return this.listPeerInfos(session);
  }

  private deliverFrame(targetPeer: InternalPeerState, frame: SwarmPeerSignalFrame): void {
    if (targetPeer.listeners.size > 0) {
      for (const listener of targetPeer.listeners) {
        listener(frame);
      }
      return;
    }
    targetPeer.inbox.push(frame);
  }

  private resolveOrCreateSession(input: {
    runId: string;
    taskId?: string;
    parentTaskId?: string;
    ownerWebId: string;
    requestedSessionId?: string;
    createNew: boolean;
    nowMs: number;
  }): InternalPeerSession {
    if (input.requestedSessionId) {
      const existing = this.sessions.get(input.requestedSessionId);
      if (existing) {
        if (existing.expiresAtMs <= input.nowMs) {
          this.deleteSession(existing);
          throw new SwarmPeerSignalingError(410, 'SESSION_EXPIRED', `Signaling session expired: ${input.requestedSessionId}`);
        }
        if (existing.runId !== input.runId || existing.owner.webId !== input.ownerWebId) {
          throw new SwarmPeerSignalingError(403, 'FORBIDDEN', 'Signaling session does not belong to this Run/owner');
        }
        return existing;
      }
      // Joining with an explicit unknown sessionId creates a session only if capacity allows.
      return this.createSession({ ...input, sessionId: input.requestedSessionId });
    }

    if (!input.createNew) {
      const indexedId = this.runSessionIndex.get(runIndexKey(input.ownerWebId, input.runId));
      if (indexedId) {
        const existing = this.sessions.get(indexedId);
        if (existing && existing.expiresAtMs > input.nowMs) {
          return existing;
        }
        if (existing) {
          this.deleteSession(existing);
        }
      }
    }

    return this.createSession({
      ...input,
      sessionId: `sp2p_${this.randomId()}`,
    });
  }

  private createSession(input: {
    sessionId: string;
    runId: string;
    taskId?: string;
    parentTaskId?: string;
    ownerWebId: string;
    nowMs: number;
  }): InternalPeerSession {
    if (this.sessions.size >= this.maxActiveSessions) {
      throw new SwarmPeerSignalingError(
        429,
        'SESSION_LIMIT_EXCEEDED',
        `Active signaling session limit reached (${this.maxActiveSessions})`,
      );
    }

    const session: InternalPeerSession = {
      sessionId: input.sessionId,
      runId: input.runId,
      taskId: input.taskId,
      parentTaskId: input.parentTaskId,
      owner: { type: 'solid', webId: input.ownerWebId },
      createdAtMs: input.nowMs,
      lastActivityMs: input.nowMs,
      expiresAtMs: input.nowMs + this.sessionTtlMs,
      nextSeq: 1,
      peers: new Map(),
      leftPeers: new Set(),
    };
    this.sessions.set(session.sessionId, session);
    this.runSessionIndex.set(runIndexKey(input.ownerWebId, input.runId), session.sessionId);
    return session;
  }

  private deleteSession(session: InternalPeerSession): void {
    this.sessions.delete(session.sessionId);
    const key = runIndexKey(session.owner.webId, session.runId);
    if (this.runSessionIndex.get(key) === session.sessionId) {
      this.runSessionIndex.delete(key);
    }
    for (const peer of session.peers.values()) {
      for (const closeListener of peer.closeListeners) {
        closeListener();
      }
      peer.listeners.clear();
      peer.closeListeners.clear();
      peer.inbox = [];
    }
    session.peers.clear();
  }

  private requireActiveSession(runId: string, sessionId: string, nowMs: number): InternalPeerSession {
    const session = this.sessions.get(sessionId);
    if (!session || session.runId !== runId) {
      throw new SwarmPeerSignalingError(404, 'SESSION_NOT_FOUND', `Signaling session not found: ${sessionId}`);
    }
    if (session.expiresAtMs <= nowMs) {
      this.deleteSession(session);
      throw new SwarmPeerSignalingError(410, 'SESSION_EXPIRED', `Signaling session expired: ${sessionId}`);
    }
    return session;
  }

  private authenticateSessionMember(
    session: InternalPeerSession,
    peerId: string,
    auth: AuthContext | undefined,
    peerCapability: string | undefined,
    nowMs: number,
  ): InternalPeerState {
    const peer = session.peers.get(peerId);
    if (!peer) {
      throw new SwarmPeerSignalingError(403, 'FORBIDDEN', `Peer ${peerId} is not a member of session ${session.sessionId}`);
    }

    // Either a verified signed peerCapability for this exact peer/session/run/owner
    // OR an authenticated Solid principal matching the peer's owner WebID.
    if (peerCapability) {
      const verified = verifyPeerCapability(peerCapability, this.signingSecret, {
        sessionId: session.sessionId,
        webId: peer.ownerWebId,
        runId: session.runId,
        peerId,
        peerRole: peer.info.peerRole,
        ...(peer.info.fingerprint ? { fingerprint: peer.info.fingerprint } : {}),
        nowMs,
      });
      if (!verified.valid) {
        throw new SwarmPeerSignalingError(403, 'INVALID_PEER_CAPABILITY', `Invalid peer capability: ${verified.reason}`);
      }
      return peer;
    }

    const solidAuth = requireSolidAuth(auth);
    if (solidAuth.webId !== peer.ownerWebId || solidAuth.webId !== session.owner.webId) {
      throw new SwarmPeerSignalingError(403, 'FORBIDDEN', 'Caller does not own this signaling session');
    }
    if (solidAuth.actor) {
      const expectedRole = peer.info.peerRole;
      if (expectedRole === 'owner') {
        throw new SwarmPeerSignalingError(403, 'FORBIDDEN', 'Agent actor cannot act as owner peer');
      }
      if (expectedRole === 'worker' && solidAuth.actor.runId !== session.runId) {
        throw new SwarmPeerSignalingError(403, 'FORBIDDEN', 'Agent actor run does not match worker peer');
      }
    }
    return peer;
  }

  private async authorizePeerRole(input: {
    auth: SolidAuthContext;
    targetRunId: string;
    targetRun: RunRecordData;
    targetTask: TaskRecordData | undefined;
    runOwnerWebId: string;
    context: StoreContext;
  }): Promise<SwarmPeerRole> {
    const { auth, targetRunId, targetRun, targetTask, runOwnerWebId, context } = input;

    // Human Solid owner: must NOT be an internal invocation, actor-scoped token, or gateway API key.
    if (!auth.internalInvocation && !auth.actor && !auth.viaGatewayApiKey) {
      return 'owner';
    }

    // Scoped agent invocation actor (`auth.actor` on SolidAuthContext).
    const actor = auth.actor;
    if (!actor) {
      throw new SwarmPeerSignalingError(403, 'FORBIDDEN', 'Constrained caller lacks an authorized agent actor identity');
    }

    if (actor.agentRole === 'worker') {
      if (actor.runId === targetRunId) {
        return 'worker';
      }
      const isSibling = await this.isSiblingWorker({
        callerRunId: actor.runId,
        callerTaskId: actor.taskId,
        targetRun,
        targetTask,
        runOwnerWebId,
        context,
      });
      if (isSibling) {
        return 'sibling_worker';
      }
      throw new SwarmPeerSignalingError(
        403,
        'FORBIDDEN',
        'Worker peer does not share parentTaskId or causal root with target Run',
      );
    }

    if (actor.agentRole === 'superagent') {
      const isAncestor = await this.isSuperAgentAncestor({
        actorRunId: actor.runId,
        actorTaskId: actor.taskId,
        targetRun,
        targetTask,
        context,
      });
      if (isAncestor) {
        return 'superagent';
      }
      throw new SwarmPeerSignalingError(
        403,
        'FORBIDDEN',
        'SuperAgent actor is not the parent or ancestor of target Run',
      );
    }

    throw new SwarmPeerSignalingError(403, 'FORBIDDEN', 'Unsupported agent actor role');
  }

  private async isSiblingWorker(input: {
    callerRunId: string;
    callerTaskId?: string;
    targetRun: RunRecordData;
    targetTask: TaskRecordData | undefined;
    runOwnerWebId: string;
    context: StoreContext;
  }): Promise<boolean> {
    const callerRun = await this.loadRunReadOnly(input.callerRunId, input.context);
    if (!callerRun) {
      return false;
    }
    const callerTaskRef = callerRun.task ?? input.callerTaskId;
    const callerTask = callerTaskRef ? await this.loadTaskReadOnly(callerTaskRef, input.context) : undefined;

    const callerExplicitOwner = extractExplicitOwnerWebId(callerRun, callerTask);
    if (callerExplicitOwner && callerExplicitOwner !== input.runOwnerWebId) {
      return false;
    }

    const targetParentTaskId = extractParentTaskId(input.targetRun, input.targetTask);
    const callerParentTaskId = extractParentTaskId(callerRun, callerTask);
    if (targetParentTaskId && callerParentTaskId && sameTaskRef(targetParentTaskId, callerParentTaskId)) {
      return true;
    }

    const targetRoot = extractRootTriggerId(input.targetRun, input.targetTask);
    const callerRoot = extractRootTriggerId(callerRun, callerTask);
    if (targetRoot && callerRoot && targetRoot === callerRoot) {
      return true;
    }

    return false;
  }

  private async isSuperAgentAncestor(input: {
    actorRunId: string;
    actorTaskId?: string;
    targetRun: RunRecordData;
    targetTask: TaskRecordData | undefined;
    context: StoreContext;
  }): Promise<boolean> {
    const targetChain = safeReadCausalChain(input.targetRun, input.targetTask);
    if (targetChain?.parentRunId && targetChain.parentRunId === input.actorRunId) {
      return true;
    }

    const actorTaskId = normalizeOptionalString(input.actorTaskId, 'actor.taskId', 512);
    if (!actorTaskId) {
      return false;
    }

    let currentParentTaskId = extractParentTaskId(input.targetRun, input.targetTask);
    const visited = new Set<string>();
    for (let depth = 0; depth < DEFAULT_MAX_ANCESTOR_DEPTH && currentParentTaskId; depth += 1) {
      if (sameTaskRef(currentParentTaskId, actorTaskId)) {
        return true;
      }
      if (visited.has(currentParentTaskId)) {
        break;
      }
      visited.add(currentParentTaskId);
      const parentTask = await this.loadTaskReadOnly(currentParentTaskId, input.context);
      if (!parentTask) {
        break;
      }
      currentParentTaskId = extractParentTaskId(undefined, parentTask);
    }

    return false;
  }

  private async loadRunReadOnly(runId: string, context: StoreContext): Promise<RunRecordData | undefined> {
    try {
      if (this.options.runStore.loadCommittedRun) {
        return await this.options.runStore.loadCommittedRun(runId, context);
      }
      return await this.options.runStore.loadRun(runId, context);
    } catch {
      return undefined;
    }
  }

  private async loadTaskReadOnly(taskId: string, context: StoreContext): Promise<TaskRecordData | undefined> {
    if (!this.options.taskStore) {
      return undefined;
    }
    try {
      if (this.options.taskStore.loadCommittedTask) {
        return await this.options.taskStore.loadCommittedTask(taskId, context);
      }
      return await this.options.taskStore.loadTask(taskId, context);
    } catch {
      return undefined;
    }
  }

  private async resolveOwnerWebId(
    run: RunRecordData,
    task: TaskRecordData | undefined,
    context: StoreContext,
  ): Promise<string | undefined> {
    if (this.options.resolveRunOwnerWebId) {
      return await this.options.resolveRunOwnerWebId(run, task, context);
    }
    const explicit = extractExplicitOwnerWebId(run, task);
    if (explicit) {
      return explicit;
    }
    // Pod-scoped stores (`PodChatKitStore`) enforce Pod ownership via the caller's authorized
    // storage binding. Only fall back to `auth.webId` when the store proves a Pod binding.
    if (this.options.runStore.getPodBaseUrl && context.auth && isSolidAuth(context.auth as AuthContext)) {
      const auth = context.auth as SolidAuthContext;
      try {
        const podBaseUrl = await this.options.runStore.getPodBaseUrl(context);
        if (podBaseUrl && podBaseUrl.trim().length > 0 && context.userId === auth.webId) {
          return auth.webId;
        }
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  private resolveFallback(runId: string): SwarmPeerFallbackDescriptor {
    if (!this.options.fallback) {
      return { kind: 'local-worker-message', path: LOCAL_WORKER_MESSAGE_PATH };
    }
    return typeof this.options.fallback === 'function'
      ? this.options.fallback(runId)
      : this.options.fallback;
  }

  private listPeerInfos(session: InternalPeerSession): SwarmPeerInfo[] {
    return [...session.peers.values()].map((peer) => ({ ...peer.info }));
  }
}

function requireSolidAuth(auth: AuthContext | undefined): SolidAuthContext {
  if (!auth) {
    throw new SwarmPeerSignalingError(401, 'UNAUTHORIZED', 'Authentication required');
  }
  if (!isSolidAuth(auth) || typeof auth.webId !== 'string' || auth.webId.trim().length === 0) {
    throw new SwarmPeerSignalingError(403, 'FORBIDDEN', 'Solid WebID authentication required');
  }
  return auth;
}

function extractExplicitOwnerWebId(
  run: RunRecordData | undefined,
  task: TaskRecordData | undefined,
): string | undefined {
  const candidates = [
    run?.metadata?.ownerWebId,
    run?.metadata?.webId,
    task?.authBinding?.webId,
    task?.metadata?.ownerWebId,
  ];
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function extractParentTaskId(
  run: RunRecordData | undefined,
  task: TaskRecordData | undefined,
): string | undefined {
  const fromTask = nonEmptyString(task?.metadata?.parentTaskId);
  if (fromTask) {
    return fromTask;
  }
  const fromRun = nonEmptyString(run?.metadata?.parentTaskId);
  if (fromRun) {
    return fromRun;
  }
  return safeReadCausalChain(run, task)?.parentTaskId;
}

function extractRootTriggerId(
  run: RunRecordData | undefined,
  task: TaskRecordData | undefined,
): string | undefined {
  return safeReadCausalChain(run, task)?.rootTriggerId;
}

function safeReadCausalChain(
  run: RunRecordData | undefined,
  task: TaskRecordData | undefined,
) {
  for (const raw of [run?.metadata?.causalChain, task?.metadata?.causalChain]) {
    if (raw === undefined || raw === null) continue;
    try {
      const chain = readCausalChain(raw);
      if (chain) {
        return chain;
      }
    } catch {
      // Malformed causal chain fails closed (returns undefined).
    }
  }
  return undefined;
}

function sameTaskRef(left: string, right: string): boolean {
  const a = left.trim();
  const b = right.trim();
  if (!a || !b) return false;
  if (a === b) return true;
  // Normalize base-relative `index.ttl#task_x` against Pod IRI `<pod>/.data/task/index.ttl#task_x`.
  if (a.endsWith(`/.data/task/${b}`) || b.endsWith(`/.data/task/${a}`)) {
    return true;
  }
  return false;
}

function runIndexKey(ownerWebId: string, runId: string): string {
  return `${ownerWebId}\0${runId}`;
}

function measureSerializedBytes(value: unknown): number {
  const encoded = JSON.stringify(value === undefined ? null : value);
  if (encoded === undefined) {
    return 0;
  }
  return Buffer.byteLength(encoded, 'utf8');
}

function normalizeIdentifier(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string') {
    throw new SwarmPeerSignalingError(400, 'INVALID_ARGUMENT', `${field} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    throw new SwarmPeerSignalingError(
      400,
      'INVALID_ARGUMENT',
      `${field} must be between 1 and ${maxLength} characters`,
    );
  }
  return trimmed;
}

function normalizeOptionalString(value: unknown, field: string, maxLength: number): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new SwarmPeerSignalingError(400, 'INVALID_ARGUMENT', `${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (trimmed.length > maxLength) {
    throw new SwarmPeerSignalingError(400, 'INVALID_ARGUMENT', `${field} exceeds ${maxLength} characters`);
  }
  return trimmed;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function isValidCapabilityClaims(value: unknown): value is SwarmPeerCapabilityClaims {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const claims = value as Record<string, unknown>;
  const validRole = claims.peerRole === 'owner'
    || claims.peerRole === 'superagent'
    || claims.peerRole === 'worker'
    || claims.peerRole === 'sibling_worker';
  return nonEmptyString(claims.sessionId) !== undefined
    && nonEmptyString(claims.webId) !== undefined
    && nonEmptyString(claims.runId) !== undefined
    && nonEmptyString(claims.peerId) !== undefined
    && validRole
    && typeof claims.expiresAt === 'number'
    && Number.isFinite(claims.expiresAt)
    && (claims.fingerprint === undefined || typeof claims.fingerprint === 'string');
}
