export type GroupInviteStatus = 'active' | 'expired' | 'revoked' | 'exhausted';
export type GroupMemberKind = 'human' | 'superagent';
export type GroupInviteRedemptionStatus = 'joined' | 'pending_acl';

export interface GroupInvitePreview {
  status: GroupInviteStatus;
  roomName: string;
  inviterDisplayName: string;
  memberCount: number;
  superAgentCount: number;
  allowSuperAgentJoin: boolean;
  expiresAt: number | null;
  maxUses: number | null;
  remainingUses: number | null;
}

export interface GroupInviteItem {
  inviteId: string;
  roomId: string;
  roomName?: string;
  creatorDisplayName?: string;
  memberCount: number;
  superAgentCount: number;
  allowSuperAgentJoin: boolean;
  maxUses: number | null;
  usesCount: number;
  remainingUses: number | null;
  expiresAt: number | null;
  revokedAt: number | null;
  createdAt: number;
  status: GroupInviteStatus;
}

export interface CreatedGroupInvite extends GroupInviteItem {
  token: string;
  inviteUrl: string;
}

export interface GroupInviteRedemption {
  redemptionId: string;
  inviteId: string;
  redeemerWebId: string;
  redeemerMatrixUserId: string;
  memberType: GroupMemberKind;
  superAgentUri?: string;
  status: GroupInviteRedemptionStatus;
  redeemedAt: number;
}

export interface GroupInviteRedeemResult {
  inviteId: string;
  roomId: string;
  roomName: string;
  status: GroupInviteRedemptionStatus;
  alreadyRedeemed: boolean;
  superAgent?: {
    agentUri: string;
    status: GroupInviteRedemptionStatus;
  };
}

export interface GroupSuperAgentGrant {
  agent: string;
  executor: string;
  workspace: string;
  allowedActors: string[];
  handoffTo: string[];
  kind?: 'superagent' | 'agent';
  displayName?: string;
}

export interface GroupMemberEntry {
  id: string;
  displayName: string;
  kind: GroupMemberKind;
  membership: 'join' | 'invite' | 'leave' | 'ban' | 'granted';
}

export interface MatrixInviteApiClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export class MatrixInviteApiError extends Error {
  public readonly status: number;
  public readonly errcode: string;

  public constructor(status: number, errcode: string, message: string) {
    super(message);
    this.name = 'MatrixInviteApiError';
    this.status = status;
    this.errcode = errcode;
  }
}

async function readJsonResponse<T>(response: Response): Promise<T> {
  const payload = (await response.json().catch(() => ({}))) as {
    errcode?: string;
    error?: string;
  } & T;
  if (!response.ok) {
    throw new MatrixInviteApiError(
      response.status,
      typeof payload.errcode === 'string' ? payload.errcode : 'M_UNKNOWN',
      typeof payload.error === 'string' ? payload.error : `请求失败（HTTP ${response.status}）`,
    );
  }
  return payload as T;
}

export function createMatrixInviteApiClient(options: MatrixInviteApiClientOptions = {}) {
  const baseUrl = (options.baseUrl ?? '').replace(/\/+$/u, '');
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  return {
    async previewInvite(token: string): Promise<GroupInvitePreview> {
      const response = await fetchFn(`${baseUrl}/api/matrix/invites/${encodeURIComponent(token)}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      return readJsonResponse<GroupInvitePreview>(response);
    },

    async redeemInvite(
      token: string,
      input: { bringSuperAgent?: { agentUri: string; displayName?: string; kind?: 'superagent' } } = {},
    ): Promise<GroupInviteRedeemResult> {
      const response = await fetchFn(`${baseUrl}/api/matrix/invites/${encodeURIComponent(token)}/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(input),
      });
      return readJsonResponse<GroupInviteRedeemResult>(response);
    },

    async listInvites(roomId: string): Promise<{
      invites: GroupInviteItem[];
      redemptions: GroupInviteRedemption[];
    }> {
      const response = await fetchFn(`${baseUrl}/api/matrix/rooms/${encodeURIComponent(roomId)}/invites`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      return readJsonResponse(response);
    },

    async createInvite(
      roomId: string,
      input: {
        expiresInSeconds?: number | null;
        maxUses?: number | null;
        allowSuperAgentJoin?: boolean;
        creatorDisplayName?: string;
      },
    ): Promise<CreatedGroupInvite> {
      const response = await fetchFn(`${baseUrl}/api/matrix/rooms/${encodeURIComponent(roomId)}/invites`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(input),
      });
      return readJsonResponse<CreatedGroupInvite>(response);
    },

    async revokeInvite(roomId: string, inviteId: string): Promise<GroupInviteItem> {
      const response = await fetchFn(
        `${baseUrl}/api/matrix/rooms/${encodeURIComponent(roomId)}/invites/${encodeURIComponent(inviteId)}`,
        {
          method: 'DELETE',
          headers: { Accept: 'application/json' },
        },
      );
      return readJsonResponse<GroupInviteItem>(response);
    },

    async directInvite(roomId: string, input: { userId: string; targetWebID?: string }): Promise<void> {
      const response = await fetchFn(`${baseUrl}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          user_id: input.userId,
          ...(input.targetWebID ? { targetWebID: input.targetWebID } : {}),
        }),
      });
      await readJsonResponse<Record<string, never>>(response);
    },

    async setRoomAgents(roomId: string, agents: GroupSuperAgentGrant[]): Promise<{ event_id: string }> {
      const response = await fetchFn(
        `${baseUrl}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/co.undefineds.agents`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ agents }),
        },
      );
      return readJsonResponse<{ event_id: string }>(response);
    },
  };
}

export async function deriveMatrixUserIdFromWebId(webId: string, serverName: string): Promise<string> {
  const bytes = new TextEncoder().encode(webId.trim());
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  return `@u_${hex}:${serverName}`;
}
