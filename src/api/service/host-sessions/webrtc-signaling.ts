import { randomBytes } from 'node:crypto';

export const WEBRTC_SIGNAL_TTL_MS = 60_000;
export const WEBRTC_MAX_PENDING_PER_OWNER = 64;
export const WEBRTC_MAX_TOTAL_SESSIONS = 1_024;
export const WEBRTC_MAX_FRAME_BYTES = 32 * 1024;
export const WEBRTC_MAX_CANDIDATES_PER_SIDE = 64;

export type WebRtcSignalStatus = 'pending' | 'answered' | 'expired';

export interface WebRtcSessionDescriptor {
  type: 'offer' | 'answer';
  sdp: string;
}

export interface WebRtcIceCandidate {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
}

export interface WebRtcSignalRecord {
  signalId: string;
  ownerWebId: string;
  deviceId: string;
  status: WebRtcSignalStatus;
  offer: WebRtcSessionDescriptor;
  answer?: WebRtcSessionDescriptor;
  clientCandidates: WebRtcIceCandidate[];
  hostCandidates: WebRtcIceCandidate[];
  createdAt: string;
  expiresAt: string;
}

export interface WebRtcSignalView {
  signalId: string;
  deviceId: string;
  status: WebRtcSignalStatus;
  offer: WebRtcSessionDescriptor;
  answer?: WebRtcSessionDescriptor;
  clientCandidates: WebRtcIceCandidate[];
  hostCandidates: WebRtcIceCandidate[];
  createdAt: string;
  expiresAt: string;
}

export interface WebRtcSignalingStoreOptions {
  ttlMs?: number;
  maxPendingPerOwner?: number;
  maxTotalSessions?: number;
  maxFrameBytes?: number;
  maxCandidatesPerSide?: number;
  now?: () => Date;
}

function httpError(statusCode: number, message: string, code: string): Error & { statusCode: number; code: string } {
  return Object.assign(new Error(message), { statusCode, code });
}

function assertBoundedBytes(value: unknown, maxBytes: number, label: string): void {
  const bytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
  if (bytes > maxBytes) {
    throw httpError(413, `${label} exceeds ${maxBytes} bytes`, 'frame_too_large');
  }
}

export function validateSdpDescriptor<T extends 'offer' | 'answer'>(
  raw: unknown,
  expectedType: T,
  maxFrameBytes = WEBRTC_MAX_FRAME_BYTES,
): { type: T; sdp: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw httpError(400, `${expectedType} must be a JSON object`, 'invalid_sdp');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.type !== expectedType) {
    throw httpError(400, `${expectedType}.type must be "${expectedType}"`, 'invalid_sdp');
  }
  if (typeof obj.sdp !== 'string' || !obj.sdp.trim()) {
    throw httpError(400, `${expectedType}.sdp must be a non-empty string`, 'invalid_sdp');
  }
  const descriptor = { type: expectedType, sdp: obj.sdp };
  assertBoundedBytes(descriptor, maxFrameBytes, expectedType);
  return descriptor;
}

export function validateIceCandidate(
  raw: unknown,
  maxFrameBytes = WEBRTC_MAX_FRAME_BYTES,
): WebRtcIceCandidate {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw httpError(400, 'candidate must be a JSON object', 'invalid_candidate');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.candidate !== 'string' || !obj.candidate.trim()) {
    throw httpError(400, 'candidate.candidate must be a non-empty string', 'invalid_candidate');
  }
  const normalized: WebRtcIceCandidate = {
    candidate: obj.candidate,
    ...(obj.sdpMid === null || typeof obj.sdpMid === 'string' ? { sdpMid: obj.sdpMid } : {}),
    ...(obj.sdpMLineIndex === null || (typeof obj.sdpMLineIndex === 'number' && Number.isInteger(obj.sdpMLineIndex) && obj.sdpMLineIndex >= 0)
      ? { sdpMLineIndex: obj.sdpMLineIndex }
      : {}),
  };
  assertBoundedBytes(normalized, maxFrameBytes, 'candidate');
  return normalized;
}

/**
 * In-memory, bounded, owner-isolated WebRTC signaling relay for host sessions.
 *
 * Strictly zero Pod RDF writes; all state expires after 60s.
 */
export class InMemoryWebRtcSignalingStore {
  public readonly ttlMs: number;
  public readonly maxPendingPerOwner: number;
  public readonly maxTotalSessions: number;
  public readonly maxFrameBytes: number;
  public readonly maxCandidatesPerSide: number;

  private readonly now: () => Date;
  private readonly sessions = new Map<string, WebRtcSignalRecord>();
  private readonly expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(options: WebRtcSignalingStoreOptions = {}) {
    this.ttlMs = Math.max(1_000, Math.floor(options.ttlMs ?? WEBRTC_SIGNAL_TTL_MS));
    this.maxPendingPerOwner = Math.max(1, Math.floor(options.maxPendingPerOwner ?? WEBRTC_MAX_PENDING_PER_OWNER));
    this.maxTotalSessions = Math.max(1, Math.floor(options.maxTotalSessions ?? WEBRTC_MAX_TOTAL_SESSIONS));
    this.maxFrameBytes = Math.max(1024, Math.floor(options.maxFrameBytes ?? WEBRTC_MAX_FRAME_BYTES));
    this.maxCandidatesPerSide = Math.max(1, Math.floor(options.maxCandidatesPerSide ?? WEBRTC_MAX_CANDIDATES_PER_SIDE));
    this.now = options.now ?? (() => new Date());
  }

  public createSession(input: {
    ownerWebId: string;
    deviceId: string;
    offer: unknown;
  }): WebRtcSignalView {
    this.pruneExpired();
    const offer = validateSdpDescriptor(input.offer, 'offer', this.maxFrameBytes);

    let ownerPending = 0;
    for (const session of this.sessions.values()) {
      if (session.ownerWebId === input.ownerWebId && session.status === 'pending') {
        ownerPending += 1;
      }
    }
    if (ownerPending >= this.maxPendingPerOwner) {
      throw httpError(429, 'Too many pending WebRTC signaling sessions for this owner', 'too_many_pending_signals');
    }

    if (this.sessions.size >= this.maxTotalSessions) {
      for (const [id, session] of [...this.sessions.entries()]) {
        if (session.status !== 'pending') {
          this.deleteSession(id);
          if (this.sessions.size < this.maxTotalSessions) break;
        }
      }
      if (this.sessions.size >= this.maxTotalSessions) {
        throw httpError(503, 'WebRTC signaling store is full', 'signaling_store_full');
      }
    }

    const nowDate = this.now();
    const signalId = `webrtc_${randomBytes(12).toString('hex')}`;
    const record: WebRtcSignalRecord = {
      signalId,
      ownerWebId: input.ownerWebId,
      deviceId: input.deviceId,
      status: 'pending',
      offer,
      clientCandidates: [],
      hostCandidates: [],
      createdAt: nowDate.toISOString(),
      expiresAt: new Date(nowDate.getTime() + this.ttlMs).toISOString(),
    };
    this.sessions.set(signalId, record);
    const timer = setTimeout(() => {
      this.deleteSession(signalId);
    }, this.ttlMs);
    timer.unref?.();
    this.expiryTimers.set(signalId, timer);

    return this.toView(record);
  }

  public getSession(signalId: string, ownerWebId: string): WebRtcSignalView | undefined {
    this.pruneExpired();
    const record = this.sessions.get(signalId);
    if (!record || record.ownerWebId !== ownerWebId) {
      return undefined;
    }
    return this.toView(record);
  }

  public async getSessionForDevice(
    signalId: string,
    deviceId: string,
    authorizeOwner: (ownerWebId: string) => boolean | Promise<boolean>,
  ): Promise<WebRtcSignalView | undefined> {
    this.pruneExpired();
    const record = this.sessions.get(signalId);
    if (!record || record.deviceId !== deviceId) {
      return undefined;
    }
    const allowed = await authorizeOwner(record.ownerWebId);
    if (!allowed) {
      return undefined;
    }
    return this.toView(record);
  }

  public recordAnswer(input: {
    signalId: string;
    ownerWebId: string;
    deviceId: string;
    answer: unknown;
  }): WebRtcSignalView {
    this.pruneExpired();
    const record = this.sessions.get(input.signalId);
    if (!record || record.ownerWebId !== input.ownerWebId) {
      throw httpError(404, 'WebRTC signaling session not found', 'signal_not_found');
    }
    if (record.deviceId !== input.deviceId) {
      throw httpError(403, 'Device does not match signaling session', 'device_mismatch');
    }
    record.answer = validateSdpDescriptor(input.answer, 'answer', this.maxFrameBytes);
    record.status = 'answered';
    return this.toView(record);
  }

  public async addCandidate(input: {
    signalId: string;
    role: 'client' | 'host';
    candidate: unknown;
    ownerWebId?: string;
    deviceId?: string;
    authorizeOwner?: (ownerWebId: string) => boolean | Promise<boolean>;
  }): Promise<{ signalId: string; role: 'client' | 'host'; count: number }> {
    this.pruneExpired();
    const candidate = validateIceCandidate(input.candidate, this.maxFrameBytes);
    const record = this.sessions.get(input.signalId);
    if (!record) {
      throw httpError(404, 'WebRTC signaling session not found', 'signal_not_found');
    }
    if (input.ownerWebId !== undefined && record.ownerWebId !== input.ownerWebId) {
      throw httpError(404, 'WebRTC signaling session not found', 'signal_not_found');
    }
    if (input.authorizeOwner) {
      const allowed = await input.authorizeOwner(record.ownerWebId);
      if (!allowed) {
        throw httpError(404, 'WebRTC signaling session not found', 'signal_not_found');
      }
    }
    if (input.role === 'host' && input.deviceId !== undefined && record.deviceId !== input.deviceId) {
      throw httpError(403, 'Device does not match signaling session', 'device_mismatch');
    }

    const target = input.role === 'host' ? record.hostCandidates : record.clientCandidates;
    if (target.length >= this.maxCandidatesPerSide) {
      throw httpError(429, `Maximum ICE candidates (${this.maxCandidatesPerSide}) reached for ${input.role}`, 'too_many_candidates');
    }
    target.push(candidate);
    return { signalId: record.signalId, role: input.role, count: target.length };
  }

  public dispose(): void {
    for (const timer of this.expiryTimers.values()) {
      clearTimeout(timer);
    }
    this.expiryTimers.clear();
    this.sessions.clear();
  }

  private pruneExpired(): void {
    const nowMs = this.now().getTime();
    for (const [id, record] of [...this.sessions.entries()]) {
      if (Date.parse(record.expiresAt) <= nowMs) {
        this.deleteSession(id);
      }
    }
  }

  private deleteSession(signalId: string): void {
    const timer = this.expiryTimers.get(signalId);
    if (timer) {
      clearTimeout(timer);
      this.expiryTimers.delete(signalId);
    }
    this.sessions.delete(signalId);
  }

  private toView(record: WebRtcSignalRecord): WebRtcSignalView {
    return {
      signalId: record.signalId,
      deviceId: record.deviceId,
      status: record.status,
      offer: record.offer,
      ...(record.answer ? { answer: record.answer } : {}),
      clientCandidates: [...record.clientCandidates],
      hostCandidates: [...record.hostCandidates],
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
    };
  }
}
