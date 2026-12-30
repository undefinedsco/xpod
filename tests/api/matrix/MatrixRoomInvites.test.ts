import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { closeAllIdentityConnections, getIdentityDatabase } from '../../../src/identity/drizzle/db';
import {
  DEFAULT_AUTO_GRANT_MAX_USES,
  DEFAULT_INVITE_EXPIRES_IN_SECONDS,
  InMemoryMatrixRoomInviteStore,
  SqlMatrixRoomInviteStore,
  hashInviteToken,
} from '../../../src/api/matrix/MatrixRoomInvites';
import { PodMatrixStore } from '../../../src/api/matrix/PodMatrixStore';
import { matrixHarness } from '../../helpers/MatrixMemoryDatabase';
import { executeQuery, executeStatement } from '../../../src/identity/drizzle/db';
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
      joinMode: 'owner_approval',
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

  it('enforces bounded defaults and rejects unbounded limits for auto_grant invites', async () => {
    const now = 2_000_000;
    const { store } = await createSqlStore(() => now);

    // Omitted limits default to 7 days and 20 uses.
    const created = await store.createInvite({
      storage: roomStorage,
      roomId,
      roomName: 'Auto Room',
      creatorWebId: alice,
      joinMode: 'auto_grant',
    });
    expect(created.invite.joinMode).toBe('auto_grant');
    expect(created.invite.maxUses).toBe(DEFAULT_AUTO_GRANT_MAX_USES);
    expect(created.invite.remainingUses).toBe(DEFAULT_AUTO_GRANT_MAX_USES);
    expect(created.invite.expiresAt).toBe(now + DEFAULT_INVITE_EXPIRES_IN_SECONDS * 1000);

    // Preview exposes joinMode and still hides private storage/identity data.
    const preview = await store.getInvitePreview(created.token);
    expect(preview?.joinMode).toBe('auto_grant');
    expect(JSON.stringify(preview)).not.toContain(alice);
    expect(JSON.stringify(preview)).not.toContain(roomStorage);
    expect(JSON.stringify(preview)).not.toContain(roomId);

    // Unbounded maxUses: null or expiresInSeconds: null MUST be rejected on auto_grant.
    await expect(store.createInvite({
      storage: roomStorage,
      roomId,
      creatorWebId: alice,
      joinMode: 'auto_grant',
      maxUses: null,
    })).rejects.toMatchObject({ status: 400, errcode: 'M_BAD_JSON' });

    await expect(store.createInvite({
      storage: roomStorage,
      roomId,
      creatorWebId: alice,
      joinMode: 'auto_grant',
      expiresInSeconds: null,
    })).rejects.toMatchObject({ status: 400, errcode: 'M_BAD_JSON' });

    // Unknown joinMode rejected.
    await expect(store.createInvite({
      storage: roomStorage,
      roomId,
      creatorWebId: alice,
      joinMode: 'public_open' as any,
    })).rejects.toMatchObject({ status: 400, errcode: 'M_BAD_JSON' });

    // owner_approval keeps backwards-compatible unbounded defaults.
    const legacy = await store.createInvite({
      storage: roomStorage,
      roomId,
      creatorWebId: alice,
      maxUses: null,
      expiresInSeconds: null,
    });
    expect(legacy.invite.joinMode).toBe('owner_approval');
    expect(legacy.invite.maxUses).toBeNull();
    expect(legacy.invite.expiresAt).toBeNull();
  });

  it('migrates legacy SQLite xpod_matrix_room_invites table without join_mode column', async () => {
    const { db, store } = await createSqlStore(() => 5_000_000);
    await executeStatement(db, sql`
      CREATE TABLE xpod_matrix_room_invites (
        invite_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        storage TEXT NOT NULL,
        room_id TEXT NOT NULL,
        room_name TEXT,
        creator_web_id TEXT NOT NULL,
        creator_display_name TEXT,
        member_count INTEGER NOT NULL DEFAULT 1,
        super_agent_count INTEGER NOT NULL DEFAULT 0,
        allow_super_agent_join INTEGER NOT NULL DEFAULT 1,
        max_uses INTEGER,
        uses_count INTEGER NOT NULL DEFAULT 0,
        expires_at BIGINT,
        revoked_at BIGINT,
        created_at BIGINT NOT NULL
      )
    `);
    const legacyToken = 'inv_legacy_token';
    await executeStatement(db, sql`
      INSERT INTO xpod_matrix_room_invites (
        invite_id, token_hash, storage, room_id, room_name, creator_web_id,
        creator_display_name, member_count, super_agent_count, allow_super_agent_join,
        max_uses, uses_count, expires_at, revoked_at, created_at
      ) VALUES (
        'inv_legacy_1', ${hashInviteToken(legacyToken)}, ${roomStorage}, ${roomId}, 'Legacy Room', ${alice},
        'Alice', 2, 0, 1, NULL, 0, NULL, NULL, 4000000
      )
    `);

    const loaded = await store.getInviteByToken(legacyToken);
    expect(loaded?.joinMode).toBe('owner_approval');
    expect(loaded?.roomName).toBe('Legacy Room');

    const fresh = await store.createInvite({
      storage: roomStorage,
      roomId,
      creatorWebId: alice,
      joinMode: 'auto_grant',
      maxUses: 5,
    });
    expect(fresh.invite.joinMode).toBe('auto_grant');
  });
});
