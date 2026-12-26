import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { registerMatrixInviteRoutes } from '../../../src/api/handlers/MatrixInviteHandler';
import { InMemoryMatrixRoomInviteStore } from '../../../src/api/matrix/MatrixRoomInvites';
import { MatrixError } from '../../../src/api/matrix/MatrixError';
import { matrixUserIdForWebId } from '../../../src/api/matrix/MatrixIdentity';
import type { ApiServer } from '../../../src/api/ApiServer';
import type { AuthenticatedRequest } from '../../../src/api/middleware/AuthMiddleware';
import type { MatrixStore } from '../../../src/api/matrix/types';

type CapturedRoute = {
  method: string;
  path: string;
  handler: Function;
  options?: { public?: boolean };
};

function createMockServer() {
  const routes: Record<string, CapturedRoute> = {};
  const capture = (method: string, path: string, handler: Function, options?: { public?: boolean }) => {
    routes[`${method} ${path}`] = { method, path, handler, options };
  };
  const server = {
    get: vi.fn((path: string, handler: Function, options?: { public?: boolean }) => capture('GET', path, handler, options)),
    post: vi.fn((path: string, handler: Function, options?: { public?: boolean }) => capture('POST', path, handler, options)),
    delete: vi.fn((path: string, handler: Function, options?: { public?: boolean }) => capture('DELETE', path, handler, options)),
  } as unknown as ApiServer;
  return { server, routes };
}

function createRequest(url: string, body?: unknown, webId?: string): AuthenticatedRequest {
  const req = new PassThrough() as PassThrough & AuthenticatedRequest;
  req.url = url;
  req.headers = { host: 'xpod.example' };
  req.auth = webId ? { type: 'solid', webId, accountId: 'acct' } as any : undefined;
  if (body !== undefined) req.end(JSON.stringify(body));
  else req.end();
  return req;
}

function createResponse() {
  let text = '';
  const response = {
    statusCode: 0,
    headers: {} as Record<string, string>,
    setHeader(name: string, value: string) {
      this.headers[name] = value;
    },
    end(chunk?: string) {
      text += chunk ?? '';
    },
  };
  return {
    response,
    body: () => JSON.parse(text) as Record<string, any>,
  };
}

const alice = 'https://id.example/alice#me';
const bob = 'https://id.example/bob#me';
const alicePod = 'https://pods.example/alice/';
const bobPod = 'https://pods.example/bob/';
const roomId = '!group-1:xpod.example';
const aliceMxid = matrixUserIdForWebId(alice, 'xpod.example');
const bobMxid = matrixUserIdForWebId(bob, 'xpod.example');

function createStoreMock(overrides: Partial<MatrixStore> = {}): MatrixStore {
  return {
    getAccount: vi.fn(async ctx => ({
      userId: ctx.webId === alice ? aliceMxid : bobMxid,
      deviceId: 'DEV1',
    })),
    createRoom: vi.fn(),
    joinRoom: vi.fn(async () => {
      throw new MatrixError(403, 'M_FORBIDDEN', 'An invitation is required');
    }),
    inviteUser: vi.fn(),
    leaveRoom: vi.fn(),
    sendEvent: vi.fn(),
    setState: vi.fn(),
    sync: vi.fn(),
    listJoinedRooms: vi.fn(async () => []),
    getMembers: vi.fn(async () => [
      { event_id: '$m1', room_id: roomId, type: 'm.room.member', sender: aliceMxid, origin_server_ts: 1, state_key: aliceMxid, content: { membership: 'join' } },
      { event_id: '$m2', room_id: roomId, type: 'm.room.member', sender: aliceMxid, origin_server_ts: 2, state_key: bobMxid, content: { membership: 'join' } },
    ]),
    listMessages: vi.fn(),
    getEvent: vi.fn(),
    getState: vi.fn(async (_roomId, type) => {
      if (type === 'm.room.create') return { creator: aliceMxid };
      if (type === 'm.room.name') return { name: 'Alpha Squad' };
      if (type === 'co.undefineds.agents') {
        return { agents: [{ agent: 'https://pods.example/alice/agents/linx#this', kind: 'superagent' }] };
      }
      throw new MatrixError(404, 'M_NOT_FOUND', 'State not found');
    }),
    ...overrides,
  };
}

describe('MatrixInviteHandler', () => {
  it('mints, previews publicly without leaking private data, redeems with SuperAgent, lists, and revokes', async () => {
    const store = createStoreMock();
    const inviteStore = new InMemoryMatrixRoomInviteStore(() => 10_000);
    const { server, routes } = createMockServer();
    registerMatrixInviteRoutes(server, {
      store,
      inviteStore,
      baseUrl: 'https://chat.example',
      resolvePodUrl: async webId => (webId === alice ? alicePod : bobPod),
    });

    // Public preview route is explicitly marked public.
    expect(routes['GET /api/matrix/invites/:token'].options).toEqual({ public: true });

    // Non-owner cannot mint an invite link.
    const denied = createResponse();
    await routes['POST /api/matrix/rooms/:roomId/invites'].handler(
      createRequest(`/api/matrix/rooms/${encodeURIComponent(roomId)}/invites`, { maxUses: 3 }, bob),
      denied.response,
      { roomId: encodeURIComponent(roomId) },
    );
    expect(denied.response.statusCode).toBe(403);

    // Owner mints an invite link.
    const minted = createResponse();
    await routes['POST /api/matrix/rooms/:roomId/invites'].handler(
      createRequest(
        `/api/matrix/rooms/${encodeURIComponent(roomId)}/invites`,
        { maxUses: 3, expiresInSeconds: 3600, allowSuperAgentJoin: true, creatorDisplayName: 'Alice' },
        alice,
      ),
      minted.response,
      { roomId: encodeURIComponent(roomId) },
    );
    expect(minted.response.statusCode).toBe(201);
    const mintedBody = minted.body();
    expect(mintedBody.token).toMatch(/^inv_/);
    expect(mintedBody.inviteUrl).toBe(`https://chat.example/invite/${encodeURIComponent(mintedBody.token)}`);
    expect(mintedBody.memberCount).toBe(2);
    expect(mintedBody.superAgentCount).toBe(1);

    // Unauthenticated preview exposes only safe metadata.
    const preview = createResponse();
    await routes['GET /api/matrix/invites/:token'].handler(
      createRequest(`/api/matrix/invites/${encodeURIComponent(mintedBody.token)}`),
      preview.response,
      { token: encodeURIComponent(mintedBody.token) },
    );
    expect(preview.response.statusCode).toBe(200);
    expect(preview.body()).toEqual({
      status: 'active',
      roomName: 'Alpha Squad',
      inviterDisplayName: 'Alice',
      memberCount: 2,
      superAgentCount: 1,
      allowSuperAgentJoin: true,
      expiresAt: 10_000 + 3_600_000,
      maxUses: 3,
      remainingUses: 3,
    });
    expect(JSON.stringify(preview.body())).not.toContain(alice);
    expect(JSON.stringify(preview.body())).not.toContain(alicePod);
    expect(JSON.stringify(preview.body())).not.toContain(roomId);

    // Bob attempts redeeming with a raw worker -> rejected with 400!
    const badWorker = createResponse();
    await routes['POST /api/matrix/invites/:token/redeem'].handler(
      createRequest(
        `/api/matrix/invites/${encodeURIComponent(mintedBody.token)}/redeem`,
        { bringSuperAgent: { agentUri: 'https://pods.example/bob/workers/w1#this', kind: 'worker' } },
        bob,
      ),
      badWorker.response,
      { token: encodeURIComponent(mintedBody.token) },
    );
    expect(badWorker.response.statusCode).toBe(400);

    // Bob redeems with his SuperAgent -> recorded as pending_acl (no Solid ACL bypass).
    const redeem = createResponse();
    await routes['POST /api/matrix/invites/:token/redeem'].handler(
      createRequest(
        `/api/matrix/invites/${encodeURIComponent(mintedBody.token)}/redeem`,
        { bringSuperAgent: { agentUri: 'https://pods.example/bob/agents/linx#this', displayName: 'Bob LinX', kind: 'superagent' } },
        bob,
      ),
      redeem.response,
      { token: encodeURIComponent(mintedBody.token) },
    );
    expect(redeem.response.statusCode).toBe(200);
    expect(redeem.body()).toMatchObject({
      roomId,
      roomName: 'Alpha Squad',
      status: 'pending_acl',
      alreadyRedeemed: false,
      superAgent: {
        agentUri: 'https://pods.example/bob/agents/linx#this',
        status: 'pending_acl',
      },
    });

    // Owner lists invites and redemptions; raw token never appears.
    const listed = createResponse();
    await routes['GET /api/matrix/rooms/:roomId/invites'].handler(
      createRequest(`/api/matrix/rooms/${encodeURIComponent(roomId)}/invites`, undefined, alice),
      listed.response,
      { roomId: encodeURIComponent(roomId) },
    );
    expect(listed.response.statusCode).toBe(200);
    expect(JSON.stringify(listed.body())).not.toContain(mintedBody.token);
    expect(listed.body().redemptions).toHaveLength(2);

    // Owner revokes invite; preview reflects revoked.
    const revoked = createResponse();
    await routes['DELETE /api/matrix/rooms/:roomId/invites/:inviteId'].handler(
      createRequest(`/api/matrix/rooms/${encodeURIComponent(roomId)}/invites/${mintedBody.inviteId}`, undefined, alice),
      revoked.response,
      { roomId: encodeURIComponent(roomId), inviteId: mintedBody.inviteId },
    );
    expect(revoked.response.statusCode).toBe(200);
    expect(revoked.body().status).toBe('revoked');

    const afterRevoke = createResponse();
    await routes['GET /api/matrix/invites/:token'].handler(
      createRequest(`/api/matrix/invites/${encodeURIComponent(mintedBody.token)}`),
      afterRevoke.response,
      { token: encodeURIComponent(mintedBody.token) },
    );
    expect(afterRevoke.body().status).toBe('revoked');
  });

  it('returns status joined when caller already has Pod access to join directly', async () => {
    const store = createStoreMock({
      joinRoom: vi.fn(async () => ({ roomId })),
    });
    const inviteStore = new InMemoryMatrixRoomInviteStore(() => 10_000);
    const { server, routes } = createMockServer();
    registerMatrixInviteRoutes(server, {
      store,
      inviteStore,
      baseUrl: 'https://chat.example',
      resolvePodUrl: async webId => (webId === alice ? alicePod : bobPod),
    });

    const { token } = await inviteStore.createInvite({
      storage: alicePod,
      roomId,
      roomName: 'Open Room',
      creatorWebId: alice,
    });

    const redeem = createResponse();
    await routes['POST /api/matrix/invites/:token/redeem'].handler(
      createRequest(`/api/matrix/invites/${encodeURIComponent(token)}/redeem`, {}, bob),
      redeem.response,
      { token: encodeURIComponent(token) },
    );
    expect(redeem.response.statusCode).toBe(200);
    expect(redeem.body().status).toBe('joined');
  });
});
