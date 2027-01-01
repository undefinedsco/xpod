import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { registerMatrixInviteRoutes } from '../../../src/api/handlers/MatrixInviteHandler';
import {
  DEFAULT_AUTO_GRANT_MAX_USES,
  DEFAULT_INVITE_EXPIRES_IN_SECONDS,
  InMemoryMatrixRoomInviteStore,
} from '../../../src/api/matrix/MatrixRoomInvites';
import { deriveRoomStorageBinding } from '../../../src/api/matrix/MatrixRoomDirectory';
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
      joinMode: 'owner_approval',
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
    expect(redeem.body().storageBinding).toEqual({ storage: alicePod, ...deriveRoomStorageBinding(alicePod, roomId) });
  });

  it('auto_grant consumes slot first, grants room-scoped ACL only, joins as redeemer, returns storageBinding, and retries idempotently', async () => {
    const events: string[] = [];
    const expectedBinding = { storage: alicePod, ...deriveRoomStorageBinding(alicePod, roomId) };
    const inviteStore = new InMemoryMatrixRoomInviteStore(() => 10_000);
    const baseConsume = inviteStore.consumeAndRecordRedemption.bind(inviteStore);
    inviteStore.consumeAndRecordRedemption = vi.fn(async (input) => {
      events.push(`consume:${input.memberType}`);
      return baseConsume(input);
    });
    const grantRoomMemberAccess = vi.fn(async (input) => {
      events.push(`grant:${input.redeemerWebId}:${input.roomContainer}`);
      return { granted: true };
    });
    const store = createStoreMock({
      joinRoom: vi.fn(async (_roomId, ctx) => {
        events.push(`join:${ctx.webId}:${ctx.roomContainer}`);
        return { roomId };
      }),
    });
    const { server, routes } = createMockServer();
    registerMatrixInviteRoutes(server, {
      store,
      inviteStore,
      baseUrl: 'https://chat.example',
      resolvePodUrl: async webId => (webId === alice ? alicePod : bobPod),
      grantRoomMemberAccess,
    });

    // Owner mints auto_grant invite with omitted limits -> defaults to maxUses=20, 7d expiry.
    const minted = createResponse();
    await routes['POST /api/matrix/rooms/:roomId/invites'].handler(
      createRequest(
        `/api/matrix/rooms/${encodeURIComponent(roomId)}/invites`,
        { joinMode: 'auto_grant', creatorDisplayName: 'Alice' },
        alice,
      ),
      minted.response,
      { roomId: encodeURIComponent(roomId) },
    );
    expect(minted.response.statusCode).toBe(201);
    const mintedBody = minted.body();
    expect(mintedBody.joinMode).toBe('auto_grant');
    expect(mintedBody.maxUses).toBe(DEFAULT_AUTO_GRANT_MAX_USES);
    expect(mintedBody.expiresAt).toBe(10_000 + DEFAULT_INVITE_EXPIRES_IN_SECONDS * 1000);

    // Public preview NEVER leaks storageBinding, Pod URL, WebID, or roomId.
    const preview = createResponse();
    await routes['GET /api/matrix/invites/:token'].handler(
      createRequest(`/api/matrix/invites/${encodeURIComponent(mintedBody.token)}`),
      preview.response,
      { token: encodeURIComponent(mintedBody.token) },
    );
    expect(preview.response.statusCode).toBe(200);
    expect(preview.body().joinMode).toBe('auto_grant');
    const previewJson = JSON.stringify(preview.body());
    expect(previewJson).not.toContain('storageBinding');
    expect(previewJson).not.toContain(expectedBinding.roomContainer);
    expect(previewJson).not.toContain(expectedBinding.chatIri);
    expect(previewJson).not.toContain(expectedBinding.threadIri);
    expect(previewJson).not.toContain(alicePod);
    expect(previewJson).not.toContain(alice);
    expect(previewJson).not.toContain(roomId);

    // Reject kind: 'worker' BEFORE consuming any slot or granting ACL.
    const workerAttempt = createResponse();
    await routes['POST /api/matrix/invites/:token/redeem'].handler(
      createRequest(
        `/api/matrix/invites/${encodeURIComponent(mintedBody.token)}/redeem`,
        { bringSuperAgent: { agentUri: 'https://pods.example/bob/workers/w1#this', kind: 'worker' } },
        bob,
      ),
      workerAttempt.response,
      { token: encodeURIComponent(mintedBody.token) },
    );
    expect(workerAttempt.response.statusCode).toBe(400);
    expect(grantRoomMemberAccess).not.toHaveBeenCalled();
    expect(events).toEqual([]);

    // Happy path redemption: consume -> grant (room container only) -> joinRoom as Bob.
    const redeemed = createResponse();
    await routes['POST /api/matrix/invites/:token/redeem'].handler(
      createRequest(`/api/matrix/invites/${encodeURIComponent(mintedBody.token)}/redeem`, {}, bob),
      redeemed.response,
      { token: encodeURIComponent(mintedBody.token) },
    );
    expect(redeemed.response.statusCode).toBe(200);
    expect(redeemed.body()).toMatchObject({
      inviteId: mintedBody.inviteId,
      roomId,
      status: 'joined',
      alreadyRedeemed: false,
      storageBinding: expectedBinding,
    });
    expect(grantRoomMemberAccess).toHaveBeenCalledTimes(1);
    expect(grantRoomMemberAccess).toHaveBeenCalledWith({
      roomId,
      storage: alicePod,
      roomContainer: expectedBinding.roomContainer,
      ownerWebId: alice,
      redeemerWebId: bob,
      inviteId: mintedBody.inviteId,
    });
    expect(expectedBinding.roomContainer).not.toBe(alicePod);
    expect(events).toEqual([
      'consume:human',
      `grant:${bob}:${expectedBinding.roomContainer}`,
      `join:${bob}:${expectedBinding.roomContainer}`,
    ]);

    // Coming back with an assistant: the link allows it and only Bob can wake it, so nobody approves it again.
    const brought = createResponse();
    await routes['POST /api/matrix/invites/:token/redeem'].handler(
      createRequest(`/api/matrix/invites/${encodeURIComponent(mintedBody.token)}/redeem`,
        { bringSuperAgent: { agentUri: 'https://pods.example/bob/agents/linx#this', displayName: 'Bob LinX' } }, bob),
      brought.response,
      { token: encodeURIComponent(mintedBody.token) },
    );
    expect(brought.body()).toMatchObject({ status: 'joined', superAgent: { status: 'joined' } });
    expect(store.setState).toHaveBeenCalledWith(roomId, 'co.undefineds.agents', bobMxid,
      { agents: [{ agent: 'https://pods.example/bob/agents/linx#this', displayName: 'Bob LinX' }] },
      expect.objectContaining({ webId: bob, podUrl: bobPod, roomStorage: alicePod }));

    // Idempotent retry does not consume another slot or re-invoke grantRoomMemberAccess.
    const retry = createResponse();
    await routes['POST /api/matrix/invites/:token/redeem'].handler(
      createRequest(`/api/matrix/invites/${encodeURIComponent(mintedBody.token)}/redeem`, {}, bob),
      retry.response,
      { token: encodeURIComponent(mintedBody.token) },
    );
    expect(retry.response.statusCode).toBe(200);
    expect(retry.body()).toMatchObject({
      status: 'joined',
      alreadyRedeemed: true,
      storageBinding: expectedBinding,
    });
    expect(grantRoomMemberAccess).toHaveBeenCalledTimes(1);
    const updated = await inviteStore.getInviteByToken(mintedBody.token);
    expect(updated?.usesCount).toBe(1);
  });

  it('rejects unbounded auto_grant limits and never grants on revoked, expired, or exhausted invites', async () => {
    let now = 10_000;
    const grantRoomMemberAccess = vi.fn(async () => ({ granted: true }));
    const store = createStoreMock({ joinRoom: vi.fn(async () => ({ roomId })) });
    const inviteStore = new InMemoryMatrixRoomInviteStore(() => now);
    const { server, routes } = createMockServer();
    registerMatrixInviteRoutes(server, {
      store,
      inviteStore,
      baseUrl: 'https://chat.example',
      resolvePodUrl: async webId => (webId === alice ? alicePod : bobPod),
      grantRoomMemberAccess,
    });

    // Reject maxUses: null and expiresInSeconds: null.
    for (const payload of [
      { joinMode: 'auto_grant', maxUses: null },
      { joinMode: 'auto_grant', expiresInSeconds: null },
      { joinMode: 'bogus' },
    ]) {
      const res = createResponse();
      await routes['POST /api/matrix/rooms/:roomId/invites'].handler(
        createRequest(`/api/matrix/rooms/${encodeURIComponent(roomId)}/invites`, payload, alice),
        res.response,
        { roomId: encodeURIComponent(roomId) },
      );
      expect(res.response.statusCode).toBe(400);
    }

    // Single-use auto_grant: first user succeeds even though slot is now full; second gets 409.
    const oneShot = await inviteStore.createInvite({
      storage: alicePod,
      roomId,
      creatorWebId: alice,
      joinMode: 'auto_grant',
      maxUses: 1,
      expiresInSeconds: 120,
    });
    const firstRedeem = createResponse();
    await routes['POST /api/matrix/invites/:token/redeem'].handler(
      createRequest(`/api/matrix/invites/${encodeURIComponent(oneShot.token)}/redeem`, {}, bob),
      firstRedeem.response,
      { token: encodeURIComponent(oneShot.token) },
    );
    expect(firstRedeem.response.statusCode).toBe(200);
    expect(firstRedeem.body().status).toBe('joined');
    expect(grantRoomMemberAccess).toHaveBeenCalledTimes(1);

    const carol = 'https://id.example/carol#me';
    const exhaustedRes = createResponse();
    await routes['POST /api/matrix/invites/:token/redeem'].handler(
      createRequest(`/api/matrix/invites/${encodeURIComponent(oneShot.token)}/redeem`, {}, carol),
      exhaustedRes.response,
      { token: encodeURIComponent(oneShot.token) },
    );
    expect(exhaustedRes.response.statusCode).toBe(409);
    expect(grantRoomMemberAccess).toHaveBeenCalledTimes(1);

    // Revoked invite -> 410 without granting ACL.
    const revokedInvite = await inviteStore.createInvite({
      storage: alicePod,
      roomId,
      creatorWebId: alice,
      joinMode: 'auto_grant',
      maxUses: 5,
      expiresInSeconds: 120,
    });
    await inviteStore.revokeInvite(alicePod, roomId, revokedInvite.invite.inviteId);
    const revokedRes = createResponse();
    await routes['POST /api/matrix/invites/:token/redeem'].handler(
      createRequest(`/api/matrix/invites/${encodeURIComponent(revokedInvite.token)}/redeem`, {}, bob),
      revokedRes.response,
      { token: encodeURIComponent(revokedInvite.token) },
    );
    expect(revokedRes.response.statusCode).toBe(410);
    expect(grantRoomMemberAccess).toHaveBeenCalledTimes(1);

    // Expired invite -> 410 without granting ACL.
    const expInvite = await inviteStore.createInvite({
      storage: alicePod,
      roomId,
      creatorWebId: alice,
      joinMode: 'auto_grant',
      maxUses: 5,
      expiresInSeconds: 60,
    });
    now += 61_000;
    const expRes = createResponse();
    await routes['POST /api/matrix/invites/:token/redeem'].handler(
      createRequest(`/api/matrix/invites/${encodeURIComponent(expInvite.token)}/redeem`, {}, bob),
      expRes.response,
      { token: encodeURIComponent(expInvite.token) },
    );
    expect(expRes.response.statusCode).toBe(410);
    expect(grantRoomMemberAccess).toHaveBeenCalledTimes(1);
  });

  it('falls back safely to pending_acl without storageBinding for owner_approval or missing/declined grant handler', async () => {
    const store = createStoreMock();
    const inviteStore = new InMemoryMatrixRoomInviteStore(() => 10_000);

    // 1) auto_grant with NO grantRoomMemberAccess wired -> pending_acl, no storageBinding.
    const s1 = createMockServer();
    registerMatrixInviteRoutes(s1.server, {
      store,
      inviteStore,
      baseUrl: 'https://chat.example',
      resolvePodUrl: async webId => (webId === alice ? alicePod : bobPod),
    });
    const autoInvite = await inviteStore.createInvite({
      storage: alicePod,
      roomId,
      creatorWebId: alice,
      joinMode: 'auto_grant',
    });
    const r1 = createResponse();
    await s1.routes['POST /api/matrix/invites/:token/redeem'].handler(
      createRequest(`/api/matrix/invites/${encodeURIComponent(autoInvite.token)}/redeem`, {}, bob),
      r1.response,
      { token: encodeURIComponent(autoInvite.token) },
    );
    expect(r1.response.statusCode).toBe(200);
    expect(r1.body().status).toBe('pending_acl');
    expect(r1.body().storageBinding).toBeUndefined();

    // 2) owner_approval NEVER calls grantRoomMemberAccess even when one is wired.
    const grantSpy = vi.fn(async () => ({ granted: true }));
    const s2 = createMockServer();
    registerMatrixInviteRoutes(s2.server, {
      store,
      inviteStore,
      baseUrl: 'https://chat.example',
      resolvePodUrl: async webId => (webId === alice ? alicePod : bobPod),
      grantRoomMemberAccess: grantSpy,
    });
    const approvalInvite = await inviteStore.createInvite({
      storage: alicePod,
      roomId,
      creatorWebId: alice,
      joinMode: 'owner_approval',
    });
    const r2 = createResponse();
    await s2.routes['POST /api/matrix/invites/:token/redeem'].handler(
      createRequest(`/api/matrix/invites/${encodeURIComponent(approvalInvite.token)}/redeem`, {}, bob),
      r2.response,
      { token: encodeURIComponent(approvalInvite.token) },
    );
    expect(r2.response.statusCode).toBe(200);
    expect(r2.body().status).toBe('pending_acl');
    expect(r2.body().storageBinding).toBeUndefined();
    expect(grantSpy).not.toHaveBeenCalled();

    // 3) auto_grant where grant handler returns { granted: false } -> pending_acl without joining.
    const declinedStore = createStoreMock({ joinRoom: vi.fn(async () => ({ roomId })) });
    const s3 = createMockServer();
    registerMatrixInviteRoutes(s3.server, {
      store: declinedStore,
      inviteStore,
      baseUrl: 'https://chat.example',
      resolvePodUrl: async webId => (webId === alice ? alicePod : bobPod),
      grantRoomMemberAccess: vi.fn(async () => ({ granted: false })),
    });
    const auto2 = await inviteStore.createInvite({
      storage: alicePod,
      roomId,
      creatorWebId: alice,
      joinMode: 'auto_grant',
    });
    const r3 = createResponse();
    await s3.routes['POST /api/matrix/invites/:token/redeem'].handler(
      createRequest(`/api/matrix/invites/${encodeURIComponent(auto2.token)}/redeem`, {}, bob),
      r3.response,
      { token: encodeURIComponent(auto2.token) },
    );
    expect(r3.response.statusCode).toBe(200);
    expect(r3.body().status).toBe('pending_acl');
    expect(r3.body().storageBinding).toBeUndefined();
    expect(declinedStore.joinRoom).not.toHaveBeenCalled();

    // 4) auto_grant where grant handler throws 403 -> pending_acl safely.
    const s4 = createMockServer();
    registerMatrixInviteRoutes(s4.server, {
      store: declinedStore,
      inviteStore,
      baseUrl: 'https://chat.example',
      resolvePodUrl: async webId => (webId === alice ? alicePod : bobPod),
      grantRoomMemberAccess: vi.fn(async () => {
        throw new MatrixError(403, 'M_FORBIDDEN', 'Owner credential unavailable');
      }),
    });
    const auto3 = await inviteStore.createInvite({
      storage: alicePod,
      roomId,
      creatorWebId: alice,
      joinMode: 'auto_grant',
    });
    const r4 = createResponse();
    await s4.routes['POST /api/matrix/invites/:token/redeem'].handler(
      createRequest(`/api/matrix/invites/${encodeURIComponent(auto3.token)}/redeem`, {}, bob),
      r4.response,
      { token: encodeURIComponent(auto3.token) },
    );
    expect(r4.response.statusCode).toBe(200);
    expect(r4.body().status).toBe('pending_acl');
    expect(r4.body().storageBinding).toBeUndefined();
  });

  it('accepts bringSuperAgent: false, still rejects true and kind: worker with 400', async () => {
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
      grantRoomMemberAccess: vi.fn(async () => ({ granted: true })),
    });

    const { token } = await inviteStore.createInvite({
      storage: alicePod,
      roomId,
      roomName: 'Group',
      creatorWebId: alice,
      joinMode: 'auto_grant',
      maxUses: 5,
      expiresInSeconds: 3600,
    });

    // bringSuperAgent: true (non-object) -> 400
    const badTrue = createResponse();
    await routes['POST /api/matrix/invites/:token/redeem'].handler(
      createRequest(`/api/matrix/invites/${encodeURIComponent(token)}/redeem`, { bringSuperAgent: true }, bob),
      badTrue.response,
      { token: encodeURIComponent(token) },
    );
    expect(badTrue.response.statusCode).toBe(400);
    expect(badTrue.body().errcode).toBe('M_BAD_JSON');

    // bringSuperAgent: { kind: 'worker', ... } -> 400
    const badWorker = createResponse();
    await routes['POST /api/matrix/invites/:token/redeem'].handler(
      createRequest(
        `/api/matrix/invites/${encodeURIComponent(token)}/redeem`,
        { bringSuperAgent: { kind: 'worker', agentUri: 'https://pods.example/bob/workers/w1#this' } },
        bob,
      ),
      badWorker.response,
      { token: encodeURIComponent(token) },
    );
    expect(badWorker.response.statusCode).toBe(400);
    expect(badWorker.body().errcode).toBe('M_BAD_JSON');

    // bringSuperAgent: false -> succeeds without adding a superagent redemption.
    const okFalse = createResponse();
    await routes['POST /api/matrix/invites/:token/redeem'].handler(
      createRequest(`/api/matrix/invites/${encodeURIComponent(token)}/redeem`, { bringSuperAgent: false }, bob),
      okFalse.response,
      { token: encodeURIComponent(token) },
    );
    expect(okFalse.response.statusCode).toBe(200);
    expect(okFalse.body().status).toBe('joined');
    expect(okFalse.body().superAgent).toBeUndefined();
    expect(okFalse.body().storageBinding).toEqual({ storage: alicePod, ...deriveRoomStorageBinding(alicePod, roomId) });
  });

  it('uses single-pass getRoomInviteSnapshot and falls back to body.roomName when m.room.name is absent', async () => {
    const getRoomInviteSnapshot = vi.fn(async (): Promise<{
      creatorUserId?: string;
      isOwner?: boolean;
      roomName?: string;
      memberCount: number;
      superAgentCount: number;
    }> => ({
      creatorUserId: aliceMxid,
      isOwner: true,
      roomName: undefined,
      memberCount: 3,
      superAgentCount: 2,
    }));
    const store = createStoreMock({ getRoomInviteSnapshot });
    const inviteStore = new InMemoryMatrixRoomInviteStore(() => 10_000);
    const { server, routes } = createMockServer();
    registerMatrixInviteRoutes(server, {
      store,
      inviteStore,
      baseUrl: 'https://chat.example',
      resolvePodUrl: async webId => (webId === alice ? alicePod : bobPod),
    });

    const minted = createResponse();
    await routes['POST /api/matrix/rooms/:roomId/invites'].handler(
      createRequest(
        `/api/matrix/rooms/${encodeURIComponent(roomId)}/invites`,
        { maxUses: 5, expiresInSeconds: 3600, roomName: 'Fallback Room Title' },
        alice,
      ),
      minted.response,
      { roomId: encodeURIComponent(roomId) },
    );
    expect(minted.response.statusCode).toBe(201);
    expect(minted.body().roomName).toBe('Fallback Room Title');
    expect(minted.body().memberCount).toBe(3);
    expect(minted.body().superAgentCount).toBe(2);
    expect(getRoomInviteSnapshot).toHaveBeenCalledTimes(1);
    expect(store.getState).not.toHaveBeenCalled();
    expect(store.getMembers).not.toHaveBeenCalled();

    // Non-owner is rejected with 403 when snapshot reports isOwner: false.
    getRoomInviteSnapshot.mockResolvedValueOnce({
      creatorUserId: aliceMxid,
      isOwner: false,
      roomName: 'Secret Room',
      memberCount: 3,
      superAgentCount: 2,
    });
    const forbidden = createResponse();
    await routes['POST /api/matrix/rooms/:roomId/invites'].handler(
      createRequest(`/api/matrix/rooms/${encodeURIComponent(roomId)}/invites`, { maxUses: 5 }, bob),
      forbidden.response,
      { roomId: encodeURIComponent(roomId) },
    );
    expect(forbidden.response.statusCode).toBe(403);
  });

  it('redeems owner self-invite idempotently as joined without inflating memberCount', async () => {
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
      grantRoomMemberAccess: vi.fn(async () => ({ granted: true })),
    });

    const { token } = await inviteStore.createInvite({
      storage: alicePod,
      roomId,
      roomName: 'Owner Room',
      creatorWebId: alice,
      memberCount: 2,
      joinMode: 'auto_grant',
      maxUses: 5,
      expiresInSeconds: 3600,
    });

    const first = createResponse();
    await routes['POST /api/matrix/invites/:token/redeem'].handler(
      createRequest(`/api/matrix/invites/${encodeURIComponent(token)}/redeem`, {}, alice),
      first.response,
      { token: encodeURIComponent(token) },
    );
    expect(first.response.statusCode).toBe(200);
    expect(first.body().status).toBe('joined');
    expect(first.body().storageBinding).toEqual({ storage: alicePod, ...deriveRoomStorageBinding(alicePod, roomId) });

    const preview = createResponse();
    await routes['GET /api/matrix/invites/:token'].handler(
      createRequest(`/api/matrix/invites/${encodeURIComponent(token)}`),
      preview.response,
      { token: encodeURIComponent(token) },
    );
    expect(preview.body().memberCount).toBe(2);
  });

  it('validates ?returnTo= safely in register.html.ejs and login.html.ejs templates', () => {
    const loadHelpers = (relativeTemplatePath: string) => {
      const source = readFileSync(path.resolve(relativeTemplatePath), 'utf8');
      const match = source.match(/<script>([\s\S]*?)<\/script>/);
      expect(match).not.toBeNull();
      // Replace the async IIFE tail so we evaluate the exact template helpers in isolation.
      const helperScript = match![1].replace(/\(\s*async\s*\(\)\s*=>\s*\{[\s\S]*\}\)\(\);?\s*$/, '');
      const sandbox: Record<string, unknown> = {
        URL,
        location: { origin: 'https://xpod.undefineds.co' },
      };
      runInNewContext(`${helperScript}\n;this.resolveSafeReturnTo = resolveSafeReturnTo; this.appendReturnTo = appendReturnTo;`, sandbox);
      return {
        resolveSafeReturnTo: sandbox.resolveSafeReturnTo as (raw: string | null) => string | null,
        appendReturnTo: sandbox.appendReturnTo as (url: string, returnTo: string | null) => string,
      };
    };

    for (const templatePath of [
      'templates/identity/password/register.html.ejs',
      'templates/identity/password/login.html.ejs',
    ]) {
      const { resolveSafeReturnTo, appendReturnTo } = loadHelpers(templatePath);

      // Safe relative paths and allowlisted origins.
      expect(resolveSafeReturnTo('/invite/inv_abc123')).toBe('/invite/inv_abc123');
      expect(resolveSafeReturnTo('/invite/inv_abc123?tab=join#ok')).toBe('/invite/inv_abc123?tab=join#ok');
      expect(resolveSafeReturnTo('https://xpod.undefineds.co/invite/inv_1')).toBe('https://xpod.undefineds.co/invite/inv_1');
      expect(resolveSafeReturnTo('https://linx.undefineds.cn/invite/inv_1')).toBe('https://linx.undefineds.cn/invite/inv_1');
      expect(resolveSafeReturnTo('https://linx.undefineds.co/channels/room-1')).toBe('https://linx.undefineds.co/channels/room-1');
      expect(resolveSafeReturnTo('http://localhost:5173/invite/inv_1')).toBe('http://localhost:5173/invite/inv_1');
      expect(resolveSafeReturnTo('http://127.0.0.1:3001/callback')).toBe('http://127.0.0.1:3001/callback');
      expect(resolveSafeReturnTo('http://[::1]:5173/')).toBe('http://[::1]:5173/');

      // Unsafe / open redirect attempts MUST be rejected.
      expect(resolveSafeReturnTo(null)).toBeNull();
      expect(resolveSafeReturnTo('   ')).toBeNull();
      expect(resolveSafeReturnTo('javascript:alert(1)')).toBeNull();
      expect(resolveSafeReturnTo('JAVASCRIPT:alert(1)')).toBeNull();
      expect(resolveSafeReturnTo('javascript%3aalert(1)')).toBeNull();
      expect(resolveSafeReturnTo('data:text/html,<script>alert(1)</script>')).toBeNull();
      expect(resolveSafeReturnTo('//evil.example/phish')).toBeNull();
      expect(resolveSafeReturnTo('/%2f/evil.example/phish')).toBeNull();
      expect(resolveSafeReturnTo('/\\evil.example')).toBeNull();
      expect(resolveSafeReturnTo('/%5cevil.example')).toBeNull();
      expect(resolveSafeReturnTo('https://evil.example/steal')).toBeNull();
      expect(resolveSafeReturnTo('https://linx.undefineds.cn.evil.example/')).toBeNull();
      expect(resolveSafeReturnTo('https://localhost.evil.example/')).toBeNull();
      expect(resolveSafeReturnTo('http://linx.undefineds.cn/')).toBeNull();
      expect(resolveSafeReturnTo('https://user:pass@linx.undefineds.cn/')).toBeNull();
      expect(resolveSafeReturnTo('/invite/%E0%A4%A')).toBeNull();
      expect(resolveSafeReturnTo('/invite/abc\r\nLocation: https://evil.example')).toBeNull();

      // appendReturnTo preserves query parameter cleanly when valid.
      expect(appendReturnTo('/.account/login/password/register/', '/invite/inv_abc'))
        .toBe('https://xpod.undefineds.co/.account/login/password/register/?returnTo=%2Finvite%2Finv_abc');
      expect(appendReturnTo('/.account/login/password/register/', null))
        .toBe('/.account/login/password/register/');
    }
  });
});
