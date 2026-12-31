import type { AuthContext } from '../auth/AuthContext';
import type { ReconcilerOwner } from '../reconciler';

export interface MatrixStoreContext {
  /** Authenticated Solid WebID used as the Pod actor/resource owner. */
  webId: string;
  /** Storage Pod selected by the current SP/gateway, not necessarily the WebID issuer origin. */
  podUrl?: string;
  auth?: AuthContext;
  /**
   * Canonical storage root of a remote room resolved from the persisted
   * directory. Internal routing hint only: it never replaces the caller, and
   * the Solid ACL and membership checks still run against that Pod.
   */
  roomStorage?: string;
  /**
   * Verified room container on `roomStorage`. When present, collection SELECTs
   * are bound to that room's own endpoint and broad Pod/parent reads are not
   * attempted. Exact document reads and writes keep their canonical paths.
   */
  roomContainer?: string;
}

export interface MatrixRoomRecord {
  roomId: string;
  canonicalAlias?: string;
  name?: string;
  topic?: string;
  creator: string;
  reconcilerOwner: ReconcilerOwner;
  createdAt: number;
}

export interface MatrixEventRecord {
  eventId: string;
  roomId: string;
  type: string;
  sender: string;
  senderWebId?: string;
  originServerTs: number;
  depth?: number;
  role?: string;
  resourceId?: string;
  txnId?: string;
  content: Record<string, unknown>;
  stateKey?: string;
  unsigned?: Record<string, unknown>;
}

export interface MatrixCreateRoomRequest {
  visibility?: 'private' | 'public';
  room_alias_name?: string;
  name?: string;
  topic?: string;
  invite?: string[];
  creation_content?: Record<string, unknown>;
  initial_state?: Array<{
    type: string;
    state_key?: string;
    content?: Record<string, unknown>;
  }>;
  preset?: string;
}

export interface MatrixSendEventRequest {
  body?: string;
  msgtype?: string;
  [key: string]: unknown;
}

export interface MatrixSyncResponse {
  next_batch: string;
  rooms: {
    invite?: Record<string, {invite_state: {events: MatrixClientEvent[]}}>;
    leave?: Record<string, {timeline: {events: MatrixClientEvent[]; limited: boolean}}>;
    join: Record<string, {
      state: { events: MatrixClientEvent[] };
      timeline: {
        events: MatrixClientEvent[];
        limited: boolean;
        prev_batch?: string;
      };
      'co.undefineds.coordination'?: {
        reconcilerOwner: ReconcilerOwner;
      };
    }>;
  };
}

export interface MatrixClientEvent {
  event_id: string;
  room_id: string;
  type: string;
  sender: string;
  origin_server_ts: number;
  content: Record<string, unknown>;
  state_key?: string;
  unsigned?: Record<string, unknown>;
}

export interface MatrixAccountInfo {
  userId: string;
  deviceId?: string;
  displayName?: string;
  avatarUrl?: string;
}

export interface MatrixRoomInviteSnapshot {
  creatorUserId?: string;
  isOwner?: boolean;
  roomName?: string;
  memberCount: number;
  superAgentCount: number;
}

export interface MatrixStore {
  getAccount(context: MatrixStoreContext): Promise<MatrixAccountInfo>;
  createRoom(input: MatrixCreateRoomRequest, context: MatrixStoreContext): Promise<MatrixRoomRecord>;
  joinRoom(roomIdOrAlias: string, context: MatrixStoreContext): Promise<{ roomId: string }>;
  /**
   * Invite by MXID. `targetWebID` is optional so legacy clients keep working;
   * when present it must be the full WebID whose canonical MXID equals userId,
   * and only then can a cross-Pod room reference be registered.
   */
  inviteUser(roomId: string, userId: string, context: MatrixStoreContext, targetWebID?: string): Promise<void>;
  leaveRoom(roomId: string, context: MatrixStoreContext): Promise<void>;
  sendEvent(
    roomId: string,
    eventType: string,
    txnId: string,
    content: MatrixSendEventRequest,
    context: MatrixStoreContext,
  ): Promise<MatrixEventRecord>;
  setState(
    roomId: string,
    eventType: string,
    stateKey: string,
    content: Record<string, unknown>,
    context: MatrixStoreContext,
  ): Promise<MatrixEventRecord>;
  sync(context: MatrixStoreContext, options?: { since?: string; limit?: number; timeout?: number; signal?: AbortSignal }): Promise<MatrixSyncResponse>;
  listJoinedRooms(context: MatrixStoreContext): Promise<string[]>;
  getMembers(roomId: string, context: MatrixStoreContext): Promise<MatrixClientEvent[]>;
  listMessages(
    roomId: string,
    context: MatrixStoreContext,
    options?: { limit?: number; dir?: 'b' | 'f'; from?: string },
  ): Promise<{ chunk: MatrixClientEvent[]; start?: string; end: string }>;
  getEvent(roomId: string, eventId: string, context: MatrixStoreContext): Promise<MatrixClientEvent>;
  getState(
    roomId: string,
    eventType: string,
    stateKey: string,
    context: MatrixStoreContext,
  ): Promise<Record<string, unknown>>;
  /** Optional single-pass room metadata snapshot used when minting invite links. */
  getRoomInviteSnapshot?(roomId: string, context: MatrixStoreContext): Promise<MatrixRoomInviteSnapshot>;
}
