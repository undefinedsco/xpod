import { P2PSignalingRequestError } from './P2PSignalingClient';
import type {
  DrainPeerSignalsResult,
  JoinPeerSessionResult,
  LeavePeerSessionResult,
  SwarmPeerSignalFrame,
  SwarmPeerSignalType,
} from '../../api/runs/SwarmPeerSignalingService';

export interface SwarmPeerSignalingClientOptions {
  apiBaseUrl: string;
  runId: string;
  token?: string;
  fetchImpl?: typeof fetch;
}

export interface SwarmPeerJoinRequest {
  peerId: string;
  sessionId?: string;
  createNew?: boolean;
  fingerprint?: string;
  publicKey?: string;
}

export interface SwarmPeerSendSignalRequest {
  sessionId: string;
  fromPeerId: string;
  toPeerId: string;
  type: SwarmPeerSignalType;
  payload: unknown;
  peerCapability?: string;
}

export interface SwarmPeerDrainSignalsRequest {
  sessionId: string;
  peerId: string;
  after?: number;
  peerCapability?: string;
}

export interface SwarmPeerLeaveRequest {
  sessionId: string;
  peerId: string;
  peerCapability?: string;
}

export interface SwarmPeerSignalingClient {
  joinSession(request: SwarmPeerJoinRequest): Promise<JoinPeerSessionResult>;
  sendSignal(request: SwarmPeerSendSignalRequest): Promise<SwarmPeerSignalFrame>;
  drainSignals(request: SwarmPeerDrainSignalsRequest): Promise<DrainPeerSignalsResult>;
  leaveSession(request: SwarmPeerLeaveRequest): Promise<LeavePeerSessionResult>;
  subscribeSignals(
    request: SwarmPeerDrainSignalsRequest & {
      signal?: AbortSignal;
      onFrame: (frame: SwarmPeerSignalFrame) => void;
    },
  ): Promise<void>;
}

/**
 * Lightweight HTTP/SSE client for the pure signaling-only Run peer session API.
 * Mirrors `createP2PSignalingClient` error and header conventions.
 */
export function createSwarmPeerSignalingClient(
  options: SwarmPeerSignalingClientOptions,
): SwarmPeerSignalingClient {
  return new HttpSwarmPeerSignalingClient(options);
}

class HttpSwarmPeerSignalingClient implements SwarmPeerSignalingClient {
  private readonly fetchImpl: typeof fetch;

  public constructor(private readonly options: SwarmPeerSignalingClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  public async joinSession(request: SwarmPeerJoinRequest): Promise<JoinPeerSessionResult> {
    return this.requestJson<JoinPeerSessionResult>(this.sessionsUrl(), {
      method: 'POST',
      body: request,
    });
  }

  public async sendSignal(request: SwarmPeerSendSignalRequest): Promise<SwarmPeerSignalFrame> {
    const result = await this.requestJson<{ frame: SwarmPeerSignalFrame }>(
      this.signalsUrl(request.sessionId),
      {
        method: 'POST',
        peerCapability: request.peerCapability,
        body: {
          fromPeerId: request.fromPeerId,
          toPeerId: request.toPeerId,
          type: request.type,
          payload: request.payload,
        },
      },
    );
    return result.frame;
  }

  public async drainSignals(request: SwarmPeerDrainSignalsRequest): Promise<DrainPeerSignalsResult> {
    const url = new URL(this.signalsUrl(request.sessionId));
    url.searchParams.set('peerId', request.peerId);
    if (request.after !== undefined) {
      url.searchParams.set('after', String(request.after));
    }
    return this.requestJson<DrainPeerSignalsResult>(url.toString(), {
      method: 'GET',
      peerCapability: request.peerCapability,
    });
  }

  public async leaveSession(request: SwarmPeerLeaveRequest): Promise<LeavePeerSessionResult> {
    const url = new URL(this.sessionUrl(request.sessionId));
    url.searchParams.set('peerId', request.peerId);
    return this.requestJson<LeavePeerSessionResult>(url.toString(), {
      method: 'DELETE',
      peerCapability: request.peerCapability,
    });
  }

  public async subscribeSignals(
    request: SwarmPeerDrainSignalsRequest & {
      signal?: AbortSignal;
      onFrame: (frame: SwarmPeerSignalFrame) => void;
    },
  ): Promise<void> {
    const url = new URL(this.signalsUrl(request.sessionId));
    url.searchParams.set('peerId', request.peerId);
    if (request.after !== undefined) {
      url.searchParams.set('after', String(request.after));
    }
    const headers = this.requestHeaders('text/event-stream', request.peerCapability);
    const response = await this.fetchImpl(url.toString(), {
      method: 'GET',
      headers,
      signal: request.signal,
    });
    if (!response.ok) {
      const responseText = await safeReadText(response);
      throw new P2PSignalingRequestError(
        `Swarm P2P signaling SSE ${url.toString()} failed with ${response.status}`,
        response.status,
        responseText,
      );
    }
    if (!response.body) {
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          parseSseBlock(block, request.onFrame);
          boundary = buffer.indexOf('\n\n');
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  private sessionsUrl(): string {
    return new URL(
      `/v1/runs/${encodeURIComponent(this.options.runId)}/p2p/sessions`,
      this.options.apiBaseUrl,
    ).toString();
  }

  private sessionUrl(sessionId: string): string {
    return `${this.sessionsUrl()}/${encodeURIComponent(sessionId)}`;
  }

  private signalsUrl(sessionId: string): string {
    return `${this.sessionUrl(sessionId)}/signals`;
  }

  private async requestJson<T>(
    url: string,
    request: {
      method: 'GET' | 'POST' | 'DELETE';
      body?: unknown;
      peerCapability?: string;
    },
  ): Promise<T> {
    const headers = this.requestHeaders('application/json', request.peerCapability);
    const response = await this.fetchImpl(url, {
      method: request.method,
      headers,
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
    });
    if (!response.ok) {
      const responseText = await safeReadText(response);
      throw new P2PSignalingRequestError(
        `Swarm P2P signaling request ${request.method} ${url} failed with ${response.status}`,
        response.status,
        responseText,
      );
    }
    return (await response.json()) as T;
  }

  private requestHeaders(accept: string, peerCapability?: string): Headers {
    const headers = new Headers({
      accept,
      'content-type': 'application/json',
    });
    if (this.options.token) {
      headers.set('authorization', `Bearer ${this.options.token}`);
    }
    if (peerCapability) {
      headers.set('x-peer-capability', peerCapability);
    }
    return headers;
  }
}

function parseSseBlock(block: string, onFrame: (frame: SwarmPeerSignalFrame) => void): void {
  let eventName = 'message';
  const dataLines: string[] = [];
  for (const rawLine of block.split('\n')) {
    const line = rawLine.replace(/\r$/u, '');
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('event:')) {
      eventName = line.slice('event:'.length).trim();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice('data:'.length).trimStart());
    }
  }
  if (eventName !== 'signal' || dataLines.length === 0) {
    return;
  }
  try {
    const parsed = JSON.parse(dataLines.join('\n')) as SwarmPeerSignalFrame;
    onFrame(parsed);
  } catch {
    // Ignore malformed SSE payloads cleanly.
  }
}

async function safeReadText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}
