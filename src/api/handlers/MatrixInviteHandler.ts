import { getLoggerFor } from 'global-logger-factory';
import type { ServerResponse } from 'node:http';
import type { ApiServer } from '../ApiServer';
import type { AuthenticatedRequest } from '../middleware/AuthMiddleware';
import { readBoundedRequestBody } from './readBoundedRequestBody';
import { MatrixError } from '../matrix/MatrixError';
import { resolveMatrixContext } from '../matrix/MatrixPodResolver';
import { matrixUserIdForWebId } from '../matrix/MatrixIdentity';
import { deriveRoomStorageBinding } from '../matrix/MatrixRoomDirectory';
import type {
  MatrixInviteJoinMode,
  MatrixInviteRedemptionStatus,
  MatrixRoomInviteStore,
} from '../matrix/MatrixRoomInvites';
import type { MatrixStore, MatrixStoreContext } from '../matrix/types';

const logger = getLoggerFor('MatrixInviteHandler');
const MAX_BODY_BYTES = 64 * 1024;

export interface RoomMemberAccessGrantInput {
  roomId: string;
  storage: string;
  roomContainer: string;
  ownerWebId: string;
  redeemerWebId: string;
  inviteId: string;
}

export interface RoomMemberAccessGrantResult {
  granted: boolean;
}

export interface MatrixInviteHandlerOptions {
  store: MatrixStore;
  inviteStore: MatrixRoomInviteStore;
  baseUrl?: string;
  /** Resolve and authorize the selected Pod from persisted ownership records. */
  resolvePodUrl?: (webId: string, requestedPodUrl?: string) => Promise<string>;
  /**
   * Optional owner-authorized, room-container-scoped ACL grant hook used only
   * when redeeming an active `joinMode: 'auto_grant'` invite. Never grants
   * Public read or broad Pod access. When omitted or returning `false` /
   * `{ granted: false }`, redemption falls back safely to `pending_acl`.
   */
  grantRoomMemberAccess?: (
    input: RoomMemberAccessGrantInput,
  ) => Promise<RoomMemberAccessGrantResult | boolean | void>;
}

/**
 * Xpod-owned shareable group-chat invite-link API.
 *
 * Keeps the public preview strictly metadata-only (zero messages, zero member
 * WebIDs, zero Pod/container URLs) and enforces room-owner authority on mint,
 * list, and revoke operations. Redemption strictly preserves Solid ACLs:
 * - `owner_approval` (default): never alters ACL; records `pending_acl` unless
 *   the redeemer already has room access.
 * - `auto_grant`: consumes a bounded invite slot first, invokes the optional
 *   owner-authorized room-container-scoped grant hook for the authenticated
 *   `redeemerWebId` only, then joins as the redeemer. Falls back safely to
 *   `pending_acl` if no grant hook is wired or access is denied.
 */
export function registerMatrixInviteRoutes(server: ApiServer, options: MatrixInviteHandlerOptions): void {
  const { store, inviteStore } = options;

  // Owner-only: mint a time-limited, max-uses-capped, revocable invite link.
  server.post('/api/matrix/rooms/:roomId/invites', async (request, response, params) => {
    try {
      const context = await buildContext(request, options);
      const roomId = decodeURIComponent(params.roomId);
      const body = await readJson<{
        expiresInSeconds?: unknown;
        maxUses?: unknown;
        allowSuperAgentJoin?: unknown;
        joinMode?: unknown;
        creatorDisplayName?: unknown;
        roomName?: unknown;
      }>(request);

      const expiresInSeconds = parseOptionalExpiresInSeconds(body?.expiresInSeconds);
      const maxUses = parseOptionalMaxUses(body?.maxUses);
      const allowSuperAgentJoin = parseOptionalBoolean(body?.allowSuperAgentJoin, 'allowSuperAgentJoin') ?? true;
      const joinMode = parseOptionalJoinMode(body?.joinMode);
      const creatorDisplayName = parseOptionalDisplayName(body?.creatorDisplayName);
      const fallbackRoomName = parseOptionalDisplayName(body?.roomName, 'Room name');

      let roomName: string | undefined;
      let memberCount = 1;
      let superAgentCount = 0;
      if (typeof store.getRoomInviteSnapshot === 'function') {
        const snapshot = await store.getRoomInviteSnapshot(roomId, context);
        if (snapshot.isOwner === false) {
          throw new MatrixError(403, 'M_FORBIDDEN', 'Room owner authority is required');
        }
        if (snapshot.isOwner === undefined && typeof snapshot.creatorUserId === 'string') {
          const account = await store.getAccount(context);
          if (snapshot.creatorUserId !== account.userId) {
            throw new MatrixError(403, 'M_FORBIDDEN', 'Room owner authority is required');
          }
        }
        roomName = snapshot.roomName?.trim() || fallbackRoomName;
        memberCount = Math.max(1, snapshot.memberCount);
        superAgentCount = Math.max(0, snapshot.superAgentCount);
      } else {
        await assertRoomOwner(store, roomId, context);
        const [stateRoomName, counts] = await Promise.all([
          readRoomName(store, roomId, context),
          readRoomCounts(store, roomId, context),
        ]);
        roomName = stateRoomName ?? fallbackRoomName;
        memberCount = counts.memberCount;
        superAgentCount = counts.superAgentCount;
      }

      const storage = context.roomStorage ?? context.podUrl;
      if (!storage) {
        throw new MatrixError(400, 'M_BAD_JSON', 'A resolved Pod URL is required');
      }

      const { invite, token } = await inviteStore.createInvite({
        storage,
        roomId,
        roomName,
        creatorWebId: context.webId,
        creatorDisplayName,
        memberCount,
        superAgentCount,
        allowSuperAgentJoin,
        joinMode,
        expiresInSeconds,
        maxUses,
      });

      const origin = (options.baseUrl?.replace(/\/+$/u, '') ?? requestBaseUrl(request));
      sendJson(response, 201, {
        ...invite,
        token,
        inviteUrl: `${origin}/invite/${encodeURIComponent(token)}`,
      });
    } catch (error) {
      sendError(response, error);
    }
  });

  // Owner-only: list invites and redemption/approval records (never exposes raw token or hash).
  server.get('/api/matrix/rooms/:roomId/invites', async (request, response, params) => {
    try {
      const context = await buildContext(request, options);
      const roomId = decodeURIComponent(params.roomId);
      await assertRoomOwner(store, roomId, context);

      const storage = context.roomStorage ?? context.podUrl;
      if (!storage) {
        throw new MatrixError(400, 'M_BAD_JSON', 'A resolved Pod URL is required');
      }
      const [invites, redemptions] = await Promise.all([
        inviteStore.listInvitesForRoom(storage, roomId),
        inviteStore.listRedemptionsForRoom(storage, roomId),
      ]);
      sendJson(response, 200, { invites, redemptions });
    } catch (error) {
      sendError(response, error);
    }
  });

  // Owner-only: revoke an invite link (idempotent).
  server.delete('/api/matrix/rooms/:roomId/invites/:inviteId', async (request, response, params) => {
    try {
      const context = await buildContext(request, options);
      const roomId = decodeURIComponent(params.roomId);
      const inviteId = decodeURIComponent(params.inviteId);
      await assertRoomOwner(store, roomId, context);

      const storage = context.roomStorage ?? context.podUrl;
      if (!storage) {
        throw new MatrixError(400, 'M_BAD_JSON', 'A resolved Pod URL is required');
      }
      const revoked = await inviteStore.revokeInvite(storage, roomId, inviteId);
      sendJson(response, 200, revoked);
    } catch (error) {
      sendError(response, error);
    }
  });

  // Public preview: safe room metadata ONLY — zero messages, zero WebIDs, zero Pod/container URLs.
  server.get('/api/matrix/invites/:token', async (_request, response, params) => {
    try {
      const token = decodeURIComponent(params.token);
      if (!token || token.length > 256) {
        throw new MatrixError(404, 'M_NOT_FOUND', 'Invite not found');
      }
      const preview = await inviteStore.getInvitePreview(token);
      if (!preview) {
        throw new MatrixError(404, 'M_NOT_FOUND', 'Invite not found');
      }
      sendJson(response, 200, preview);
    } catch (error) {
      sendError(response, error);
    }
  }, { public: true });

  // Authenticated recipient redeems an invite link to join (optionally bringing their SuperAgent).
  server.post('/api/matrix/invites/:token/redeem', async (request, response, params) => {
    try {
      const context = await buildContext(request, options);
      const token = decodeURIComponent(params.token);
      const body = await readJson<{
        bringSuperAgent?: unknown;
      }>(request);

      // Reject disallowed agent payloads (e.g. raw `kind: 'worker'`) before
      // consuming any invite slot or invoking ACL grant hooks.
      const bringSuperAgent = parseBringSuperAgent(body?.bringSuperAgent);

      const invite = await inviteStore.getInviteByToken(token);
      if (!invite) {
        throw new MatrixError(404, 'M_NOT_FOUND', 'Invite not found');
      }

      if (bringSuperAgent && !invite.allowSuperAgentJoin) {
        throw new MatrixError(403, 'M_FORBIDDEN', 'This invite does not allow bringing a SuperAgent');
      }

      const account = await store.getAccount(context);
      const redeemerMatrixUserId = account.userId || deriveMxidFallback(context.webId, options.baseUrl);
      const storageBinding = deriveRoomStorageBinding(invite.storage, invite.roomId);
      const roomContext: MatrixStoreContext = {
        ...context,
        roomStorage: invite.storage,
        roomContainer: storageBinding.roomContainer,
      };

      // Atomically validate (not revoked, not expired, not exhausted) and
      // consume a slot BEFORE any ACL grant or join attempt. Repeat redemptions
      // by the same WebID are idempotent and do not consume additional slots.
      const consumed = await inviteStore.consumeAndRecordRedemption({
        token,
        redeemerWebId: context.webId,
        redeemerMatrixUserId,
        memberType: 'human',
        superAgentUri: bringSuperAgent?.agentUri,
        status: 'pending_acl',
      });

      const previousStatus = consumed.redemption.status;
      let status: MatrixInviteRedemptionStatus = previousStatus;
      const inviteStillUnexpired = consumed.invite.revokedAt === null
        && (consumed.invite.expiresAt === null || consumed.invite.expiresAt > Date.now());
      const canAttemptJoin = status !== 'joined' && (!consumed.alreadyRedeemed || inviteStillUnexpired);

      if (canAttemptJoin) {
        let shouldAttemptJoin = true;
        if (invite.joinMode === 'auto_grant' && options.grantRoomMemberAccess) {
          try {
            const grantResult = await options.grantRoomMemberAccess({
              roomId: invite.roomId,
              storage: invite.storage,
              roomContainer: storageBinding.roomContainer,
              ownerWebId: invite.creatorWebId,
              redeemerWebId: context.webId,
              inviteId: invite.inviteId,
            });
            shouldAttemptJoin = grantResult === undefined
              || grantResult === true
              || (typeof grantResult === 'object' && grantResult !== null && grantResult.granted === true);
          } catch (error) {
            if ((error instanceof MatrixError && (error.status === 403 || error.status === 404)) || isPodAuthFailure(error)) {
              logger.warn(`Auto-grant room ACL failed for invite ${invite.inviteId}; falling back to pending_acl`);
              shouldAttemptJoin = false;
            } else {
              throw error;
            }
          }
        }

        if (shouldAttemptJoin) {
          try {
            await store.joinRoom(invite.roomId, roomContext);
            status = 'joined';
          } catch (error) {
            if (error instanceof MatrixError && (error.status === 403 || error.status === 404)) {
              status = 'pending_acl';
            } else if (isPodAuthFailure(error)) {
              status = 'pending_acl';
            } else {
              throw error;
            }
          }
        } else {
          status = 'pending_acl';
        }

        if (status === 'joined') {
          await inviteStore.updateRedemptionStatus(consumed.redemption.redemptionId, 'joined');
        }
      }

      let superAgentRedemptionStatus: MatrixInviteRedemptionStatus | undefined;
      let broughtAgents = 0;
      if (bringSuperAgent) {
        const agentResult = await inviteStore.consumeAndRecordRedemption({
          token,
          redeemerWebId: context.webId,
          redeemerMatrixUserId,
          memberType: 'superagent',
          superAgentUri: bringSuperAgent.agentUri,
          status: 'pending_acl',
        });
        superAgentRedemptionStatus = agentResult.redemption.status;
        if (status === 'joined' && superAgentRedemptionStatus !== 'joined') {
          // The link's owner allowed it, and only the member can wake it, so nobody has to approve it again.
          await store.setState(invite.roomId, 'co.undefineds.agents', redeemerMatrixUserId, {
            agents: [{ agent: bringSuperAgent.agentUri, ...(bringSuperAgent.displayName ? { displayName: bringSuperAgent.displayName } : {}) }],
          }, roomContext);
          await inviteStore.updateRedemptionStatus(agentResult.redemption.redemptionId, 'joined');
          superAgentRedemptionStatus = 'joined';
          broughtAgents = 1;
        }
      }

      if (status === 'joined' && previousStatus !== 'joined' && context.webId !== invite.creatorWebId) {
        await inviteStore.updateRoomCounts(
          invite.storage,
          invite.roomId,
          invite.memberCount + 1,
          invite.superAgentCount + broughtAgents,
        );
      }

      sendJson(response, 200, {
        inviteId: consumed.invite.inviteId,
        roomId: consumed.invite.roomId,
        roomName: consumed.invite.roomName ?? '群聊房间',
        status,
        alreadyRedeemed: consumed.alreadyRedeemed,
        ...(status === 'joined' ? { storageBinding: { storage: invite.storage, ...storageBinding } } : {}),
        ...(superAgentRedemptionStatus ? {
          superAgent: {
            agentUri: bringSuperAgent!.agentUri,
            status: superAgentRedemptionStatus,
          },
        } : {}),
      });
    } catch (error) {
      sendError(response, error);
    }
  });
}

async function assertRoomOwner(store: MatrixStore, roomId: string, context: MatrixStoreContext): Promise<void> {
  try {
    const createState = await store.getState(roomId, 'm.room.create', '', context);
    const account = await store.getAccount(context);
    if (typeof createState.creator === 'string' && createState.creator !== account.userId) {
      throw new MatrixError(403, 'M_FORBIDDEN', 'Room owner authority is required');
    }
  } catch (error) {
    if (error instanceof MatrixError) throw error;
    throw error;
  }
}

async function readRoomName(store: MatrixStore, roomId: string, context: MatrixStoreContext): Promise<string | undefined> {
  try {
    const state = await store.getState(roomId, 'm.room.name', '', context);
    return typeof state.name === 'string' && state.name.trim() ? state.name.trim() : undefined;
  } catch (error) {
    if (error instanceof MatrixError && error.status === 404) return undefined;
    throw error;
  }
}

async function readRoomCounts(
  store: MatrixStore,
  roomId: string,
  context: MatrixStoreContext,
): Promise<{ memberCount: number; superAgentCount: number }> {
  let memberCount = 1;
  let superAgentCount = 0;
  try {
    const members = await store.getMembers(roomId, context);
    const joined = members.filter(event => event.content?.membership === 'join').length;
    if (joined > 0) memberCount = joined;
  } catch (error) {
    if (!(error instanceof MatrixError && error.status === 404)) throw error;
  }
  try {
    const agentsState = await store.getState(roomId, 'co.undefineds.agents', '', context);
    if (Array.isArray(agentsState.agents)) {
      superAgentCount = agentsState.agents.length;
    }
  } catch (error) {
    if (!(error instanceof MatrixError && error.status === 404)) throw error;
  }
  return { memberCount, superAgentCount };
}

function parseBringSuperAgent(value: unknown): {
  agentUri: string;
  displayName?: string;
} | undefined {
  if (value === undefined || value === null || value === false) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new MatrixError(400, 'M_BAD_JSON', 'bringSuperAgent must be an object');
  }
  const obj = value as Record<string, unknown>;
  if (obj.kind === 'worker') {
    throw new MatrixError(400, 'M_BAD_JSON', 'Raw workers cannot join group rooms; only SuperAgents are allowed');
  }
  if (obj.kind !== undefined && obj.kind !== 'superagent' && obj.kind !== 'agent') {
    throw new MatrixError(400, 'M_BAD_JSON', 'Unsupported agent kind');
  }
  if (typeof obj.agentUri !== 'string' || !obj.agentUri.trim()) {
    throw new MatrixError(400, 'M_BAD_JSON', 'bringSuperAgent.agentUri must be a non-empty HTTP(S) URI');
  }
  const agentUri = obj.agentUri.trim();
  let parsed: URL;
  try {
    parsed = new URL(agentUri);
  } catch {
    throw new MatrixError(400, 'M_BAD_JSON', 'bringSuperAgent.agentUri must be a valid HTTP(S) URI');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new MatrixError(400, 'M_BAD_JSON', 'bringSuperAgent.agentUri must be HTTP(S) without credentials');
  }
  const displayName = parseOptionalDisplayName(obj.displayName);
  return { agentUri, ...(displayName ? { displayName } : {}) };
}

function parseOptionalExpiresInSeconds(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new MatrixError(400, 'M_BAD_JSON', 'expiresInSeconds must be an integer or null');
  }
  return value;
}

function parseOptionalMaxUses(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new MatrixError(400, 'M_BAD_JSON', 'maxUses must be an integer or null');
  }
  return value;
}

function parseOptionalJoinMode(value: unknown): MatrixInviteJoinMode | undefined {
  if (value === undefined || value === null) return undefined;
  if (value !== 'auto_grant' && value !== 'owner_approval') {
    throw new MatrixError(400, 'M_BAD_JSON', 'joinMode must be auto_grant or owner_approval');
  }
  return value;
}

function parseOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw new MatrixError(400, 'M_BAD_JSON', `${field} must be a boolean`);
  }
  return value;
}

function parseOptionalDisplayName(value: unknown, field = 'Display name'): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new MatrixError(400, 'M_BAD_JSON', `${field} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 80) {
    throw new MatrixError(400, 'M_BAD_JSON', `${field} must be at most 80 characters`);
  }
  return trimmed;
}

function deriveMxidFallback(webId: string, baseUrl?: string): string {
  try {
    const serverName = new URL(baseUrl ?? webId).host || 'localhost';
    return matrixUserIdForWebId(webId, serverName);
  } catch {
    return matrixUserIdForWebId(webId, 'localhost');
  }
}

async function buildContext(request: AuthenticatedRequest, options: MatrixInviteHandlerOptions): Promise<MatrixStoreContext> {
  if (!options.resolvePodUrl) {
    throw new MatrixError(503, 'M_UNAVAILABLE', 'Matrix Pod lookup is unavailable');
  }
  return resolveMatrixContext(request, options.resolvePodUrl);
}

async function readJson<T>(request: AuthenticatedRequest): Promise<T | undefined> {
  const chunks = await readBoundedRequestBody(request, MAX_BODY_BYTES, 'Request body exceeds 64 KiB');
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return undefined;
  const value: unknown = JSON.parse(raw);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new MatrixError(400, 'M_BAD_JSON', 'Request body must be an object');
  }
  return value as T;
}

function requestBaseUrl(request: AuthenticatedRequest): string {
  return `http://${request.headers.host ?? 'localhost'}`;
}

function isPodAuthFailure(error: unknown): boolean {
  const seen = new Set<object>();
  for (let depth = 0; depth < 6 && error && typeof error === 'object' && !seen.has(error); depth++) {
    seen.add(error);
    const failure = error as { status?: unknown; statusCode?: unknown; message?: unknown; cause?: unknown };
    if ([failure.status, failure.statusCode].some(status => status === 401 || status === 403)) return true;
    if (typeof failure.message === 'string' && /^Write failed for \S+: (?:401 Unauthorized|403 Forbidden)(?:\s|$)/.test(failure.message)) return true;
    error = failure.cause;
  }
  return false;
}

function sendJson(response: ServerResponse, status: number, data: unknown): void {
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify(data));
}

function sendError(response: ServerResponse, error: unknown): void {
  if (error instanceof MatrixError) {
    sendJson(response, error.status, { errcode: error.errcode, error: error.message });
  } else if (error instanceof SyntaxError || error instanceof URIError) {
    sendJson(response, 400, { errcode: 'M_BAD_JSON', error: 'Malformed JSON or URL encoding' });
  } else if (isPodAuthFailure(error)) {
    sendJson(response, 403, { errcode: 'M_FORBIDDEN', error: 'Pod access was denied.' });
  } else {
    logger.error(`Matrix invite handler error: ${error instanceof Error ? error.name : typeof error}`);
    sendJson(response, 500, { errcode: 'M_UNKNOWN', error: 'Internal server error' });
  }
}
