import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { closeAllIdentityConnections, getIdentityDatabase } from '../../../src/identity/drizzle/db';
import {
  InMemoryMatrixRoomInviteStore,
  SqlMatrixRoomInviteStore,
  hashInviteToken,
} from '../../../src/api/matrix/MatrixRoomInvites';
import { PodMatrixStore } from '../../../src/api/matrix/PodMatrixStore';
import { matrixHarness } from '../../helpers/MatrixMemoryDatabase';
import { executeQuery } from '../../../src/identity/drizzle/db';
import { sql } from 'drizzle-orm';

const tempDirs: string[] = [];
afterEach(async () => {
  await closeAllIdentityConnections();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function createSqlStore(clock: () => number = () => Date.now()) {
  const dir = mkdtempSync(path.join(tmpdir(), 'xpod-matrix-invites-'));
  tempDirs.push(dir);
  const db = getIdentityDatabase(`sqlite:${path.join(dir, 'identity.sqlite')}`);
  return { db, store: new SqlMatrixRoomInviteStore(db, clock) };
}

const roomStorage = 'https://pods.example/alice/';
const roomId = '!group-1:example.test';
const alice = 'https://id.example/alice#me';
const bob = 'https://id.example/bob#me';
const carol = 'https://id.example/carol#me';
const bobSuperAgent = 'https://pods.example/bob/agents/superagent#this';

describe('MatrixRoomInvites', () => {
  it('stores only SHA-256 token hashes in SQLite and never leaks raw tokens or private fields in preview', async () => {
    const { db, store } = await createSqlStore(() => 1_000_000);
    const { invite, token } = await store.createInvite({
      storage: roomStorage,
      roomId,
      roomName: 'Core Team',
      creatorWebId: alice,
      creatorDisplayName: 'Alice',
      memberCount: 2,
      superAgentCount: 1,
      allowSuperAgentJoin: true,
      expiresInSeconds: 3600,
      maxUses: 5,
    });

    expect(token.startsWith('inv_')).toBe(true);
    expect(invite.status).toBe('active');
    expect(invite.remainingUses).toBe(5);

    // Raw token must never exist anywhere in SQLite.
    const rows = await executeQuery<{ token_hash: string }>(
      db,
      sql`SELECT token_hash FROM xpod_matrix_room_invites WHERE invite_id = ${invite.inviteId}`,
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].token_hash).toBe(hashInviteToken(token));
    expect(rows.rows[0].token_hash).not.toBe(token);

    // Preview returns ONLY safe metadata.
    const preview = await store.getInvitePreview(token);
    expect(preview).toEqual({
      status: 'active',
      roomName: 'Core Team',
      inviterDisplayName: 'Alice',
      memberCount: 2,
      superAgentCount: 1,
      allowSuperAgentJoin: true,
      expiresAt: 1_000_000 + 3600_000,
      maxUses: 5,
      remainingUses: 5,
    });
    const serialized = JSON.stringify(preview);
    expect(serialized).not.toContain(alice);
    expect(serialized).not.toContain(roomStorage);
    expect(serialized).not.toContain(roomId);
    expect(serialized).not.toContain(token);
  });

  it('enforces maxUses, expiry, revocation, and idempotent repeat redemption in SQLite', async () => {
    let now = 10_000;
    const { store } = await createSqlStore(() => now);
    const { invite, token } = await store.createInvite({
      storage: roomStorage,
      roomId,
      roomName: 'Design Review',
      creatorWebId: alice,
      maxUses: 1,
      expiresInSeconds: 120,
    });

    // First redemption by Bob succeeds and consumes the sole slot.
    const first = await store.consumeAndRecordRedemption({
      token,
      redeemerWebId: bob,
      redeemerMatrixUserId: '@u_bob:example.test',
      memberType: 'human',
      status: 'pending_acl',
    });
    expect(first.alreadyRedeemed).toBe(false);
    expect(first.invite.usesCount).toBe(1);

    // Repeat redemption by Bob is idempotent and does not fail on maxUses.
    const repeat = await store.consumeAndRecordRedemption({
      token,
      redeemerWebId: bob,
      redeemerMatrixUserId: '@u_bob:example.test',
      memberType: 'human',
      status: 'joined',
    });
    expect(repeat.alreadyRedeemed).toBe(true);
    expect(repeat.invite.usesCount).toBe(1);

    // Carol cannot redeem because maxUses=1 is exhausted.
    await expect(store.consumeAndRecordRedemption({
      token,
      redeemerWebId: carol,
      redeemerMatrixUserId: '@u_carol:example.test',
      memberType: 'human',
      status: 'pending_acl',
    })).rejects.toMatchObject({ status: 409, errcode: 'M_CONFLICT' });

    // SuperAgent redemption by Bob succeeds without consuming another human slot.
    const sa = await store.consumeAndRecordRedemption({
      token,
      redeemerWebId: bob,
      redeemerMatrixUserId: '@u_bob:example.test',
      memberType: 'superagent',
      superAgentUri: bobSuperAgent,
      status: 'pending_acl',
    });
    expect(sa.alreadyRedeemed).toBe(false);

    // Expiry blocks redemption.
    const exp = await store.createInvite({
      storage: roomStorage,
      roomId,
      creatorWebId: alice,
      expiresInSeconds: 60,
    });
    now += 61_000;
    await expect(store.consumeAndRecordRedemption({
      token: exp.token,
      redeemerWebId: carol,
      redeemerMatrixUserId: '@u_carol:example.test',
      memberType: 'human',
      status: 'pending_acl',
    })).rejects.toMatchObject({ status: 410, errcode: 'M_INVITE_EXPIRED' });

    // Revocation blocks redemption and is idempotent.
    const revoked = await store.revokeInvite(roomStorage, roomId, invite.inviteId);
    expect(revoked.status).toBe('revoked');
    const revokedAgain = await store.revokeInvite(roomStorage, roomId, invite.inviteId);
    expect(revokedAgain.revokedAt).toBe(revoked.revokedAt);
  });

  it('prevents concurrent over-redemption beyond maxUses', async () => {
    const { store } = await createSqlStore();
    const { token } = await store.createInvite({
      storage: roomStorage,
      roomId,
      creatorWebId: alice,
      maxUses: 2,
      expiresInSeconds: 600,
    });
    const results = await Promise.allSettled(
      [bob, carol, 'https://id.example/dave#me'].map((webId, index) =>
        store.consumeAndRecordRedemption({
          token,
          redeemerWebId: webId,
          redeemerMatrixUserId: `@u_${index}:example.test`,
          memberType: 'human',
          status: 'pending_acl',
        }),
      ),
    );
    const fulfilled = results.filter(item => item.status === 'fulfilled');
    const rejected = results.filter(item => item.status === 'rejected');
    expect(fulfilled).toHaveLength(2);
    expect(rejected).toHaveLength(1);
  });

  it('in-memory store supports full lifecycle cleanly', async () => {
    const store = new InMemoryMatrixRoomInviteStore(() => 5000);
    const { invite, token } = await store.createInvite({
      storage: roomStorage,
      roomId,
      roomName: 'InMem Room',
      creatorWebId: alice,
      maxUses: 2,
      expiresInSeconds: 120,
    });
    expect(await store.listInvitesForRoom(roomStorage, roomId)).toHaveLength(1);
    const preview = await store.getInvitePreview(token);
    expect(preview?.roomName).toBe('InMem Room');
    await store.revokeInvite(roomStorage, roomId, invite.inviteId);
    expect((await store.getInvitePreview(token))?.status).toBe('revoked');
  });

  it('rejects raw workers in co.undefineds.agents while accepting superagent grants', async () => {
    const { context } = matrixHarness();
    const store = new PodMatrixStore({ serverName: 'example.test' });
    const room = await store.createRoom({ name: 'SuperAgent Group' }, context);

    // Raw worker MUST be rejected.
    await expect(store.setState(room.roomId, 'co.undefineds.agents', '', {
      agents: [{
        agent: 'https://pod.example/alice/workers/private-worker#this',
        executor: context.webId,
        workspace: context.podUrl,
        allowedActors: [context.webId],
        handoffTo: [],
        kind: 'worker',
      }],
    }, context)).rejects.toMatchObject({ status: 400, errcode: 'M_BAD_JSON' });

    // SuperAgent grant MUST succeed.
    await expect(store.setState(room.roomId, 'co.undefineds.agents', '', {
      agents: [{
        agent: 'https://pod.example/alice/agents/superagent#this',
        executor: context.webId,
        workspace: context.podUrl,
        allowedActors: [context.webId],
        handoffTo: [],
        kind: 'superagent',
        displayName: 'Alice LinX',
      }],
    }, context)).resolves.toMatchObject({ eventId: expect.any(String) });
  });
});
