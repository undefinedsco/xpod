import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  executeQuery,
  executeStatement,
  isDatabaseSqlite,
  type IdentityDatabase,
} from '../../identity/drizzle/db';
import { MatrixError } from './MatrixError';
import { canonicalStorageRoot } from './MatrixRoomDirectory';

export type MatrixInviteStatus = 'active' | 'expired' | 'revoked' | 'exhausted';
export type MatrixInviteJoinMode = 'auto_grant' | 'owner_approval';
export type MatrixInviteMemberType = 'human' | 'superagent';
export type MatrixInviteRedemptionStatus = 'joined' | 'pending_acl';

export interface MatrixRoomInviteRecord {
  inviteId: string;
  storage: string;
  roomId: string;
  roomName?: string;
  creatorWebId: string;
  creatorDisplayName?: string;
  memberCount: number;
  superAgentCount: number;
  allowSuperAgentJoin: boolean;
  joinMode: MatrixInviteJoinMode;
  maxUses: number | null;
  usesCount: number;
  expiresAt: number | null;
  revokedAt: number | null;
  createdAt: number;
}

export interface MatrixRoomInvitePublicView {
  inviteId: string;
  roomId: string;
  roomName?: string;
  creatorDisplayName?: string;
  memberCount: number;
  superAgentCount: number;
  allowSuperAgentJoin: boolean;
  joinMode: MatrixInviteJoinMode;
  maxUses: number | null;
  usesCount: number;
  remainingUses: number | null;
  expiresAt: number | null;
  revokedAt: number | null;
  createdAt: number;
  status: MatrixInviteStatus;
}

/**
 * Safe public preview returned to unauthenticated visitors opening /invite/:token.
 *
 * Intentionally excludes room messages, member WebIDs, Pod roots, room container
 * URLs, invite tokens, and token hashes.
 */
export interface MatrixRoomInvitePreview {
  status: MatrixInviteStatus;
  roomName: string;
  inviterDisplayName: string;
  memberCount: number;
  superAgentCount: number;
  allowSuperAgentJoin: boolean;
  joinMode: MatrixInviteJoinMode;
  expiresAt: number | null;
  maxUses: number | null;
  remainingUses: number | null;
}

export interface MatrixRoomInviteRedemption {
  redemptionId: string;
  inviteId: string;
  redeemerWebId: string;
  redeemerMatrixUserId: string;
  memberType: MatrixInviteMemberType;
  superAgentUri?: string;
  status: MatrixInviteRedemptionStatus;
  redeemedAt: number;
}

export interface CreateRoomInviteInput {
  storage: string;
  roomId: string;
  roomName?: string;
  creatorWebId: string;
  creatorDisplayName?: string;
  memberCount?: number;
  superAgentCount?: number;
  allowSuperAgentJoin?: boolean;
  joinMode?: MatrixInviteJoinMode;
  expiresInSeconds?: number | null;
  maxUses?: number | null;
}

export interface CreatedRoomInvite {
  invite: MatrixRoomInvitePublicView;
  /** Returned once at mint time; only its SHA-256 digest is persisted. */
  token: string;
}

export interface MatrixRoomInviteStore {
  createInvite(input: CreateRoomInviteInput): Promise<CreatedRoomInvite>;
  listInvitesForRoom(storage: string, roomId: string): Promise<MatrixRoomInvitePublicView[]>;
  listRedemptionsForRoom(storage: string, roomId: string): Promise<MatrixRoomInviteRedemption[]>;
  revokeInvite(storage: string, roomId: string, inviteId: string): Promise<MatrixRoomInvitePublicView>;
  getInviteByToken(token: string): Promise<MatrixRoomInviteRecord | undefined>;
  getInvitePreview(token: string): Promise<MatrixRoomInvitePreview | undefined>;
  consumeAndRecordRedemption(input: {
    token: string;
    redeemerWebId: string;
    redeemerMatrixUserId: string;
    memberType: MatrixInviteMemberType;
    superAgentUri?: string;
    status: MatrixInviteRedemptionStatus;
    now?: number;
  }): Promise<{
    invite: MatrixRoomInviteRecord;
    redemption: MatrixRoomInviteRedemption;
    alreadyRedeemed: boolean;
  }>;
  updateRedemptionStatus(redemptionId: string, status: MatrixInviteRedemptionStatus): Promise<void>;
  updateRoomCounts(storage: string, roomId: string, memberCount: number, superAgentCount: number): Promise<void>;
}

export const DEFAULT_INVITE_EXPIRES_IN_SECONDS = 7 * 24 * 60 * 60; // 7 days
export const DEFAULT_AUTO_GRANT_MAX_USES = 20;
export const MIN_INVITE_EXPIRES_IN_SECONDS = 60;
export const MAX_INVITE_EXPIRES_IN_SECONDS = 30 * 24 * 60 * 60; // 30 days
export const MAX_INVITE_MAX_USES = 1000;

export function hashInviteToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function generateInviteToken(): string {
  return `inv_${randomBytes(32).toString('base64url')}`;
}

export function verifyInviteTokenHash(token: string, expectedHash: string): boolean {
  const actual = Buffer.from(hashInviteToken(token), 'hex');
  const expected = Buffer.from(expectedHash, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function computeInviteStatus(
  invite: Pick<MatrixRoomInviteRecord, 'revokedAt' | 'expiresAt' | 'maxUses' | 'usesCount'>,
  now = Date.now(),
): MatrixInviteStatus {
  if (invite.revokedAt !== null) return 'revoked';
  if (invite.expiresAt !== null && invite.expiresAt <= now) return 'expired';
  if (invite.maxUses !== null && invite.usesCount >= invite.maxUses) return 'exhausted';
  return 'active';
}

export function toInvitePublicView(record: MatrixRoomInviteRecord, now = Date.now()): MatrixRoomInvitePublicView {
  const remainingUses = record.maxUses === null ? null : Math.max(0, record.maxUses - record.usesCount);
  return {
    inviteId: record.inviteId,
    roomId: record.roomId,
    ...(record.roomName ? { roomName: record.roomName } : {}),
    ...(record.creatorDisplayName ? { creatorDisplayName: record.creatorDisplayName } : {}),
    memberCount: record.memberCount,
    superAgentCount: record.superAgentCount,
    allowSuperAgentJoin: record.allowSuperAgentJoin,
    joinMode: record.joinMode,
    maxUses: record.maxUses,
    usesCount: record.usesCount,
    remainingUses,
    expiresAt: record.expiresAt,
    revokedAt: record.revokedAt,
    createdAt: record.createdAt,
    status: computeInviteStatus(record, now),
  };
}

export function toInvitePreview(record: MatrixRoomInviteRecord, now = Date.now()): MatrixRoomInvitePreview {
  const remainingUses = record.maxUses === null ? null : Math.max(0, record.maxUses - record.usesCount);
  return {
    status: computeInviteStatus(record, now),
    roomName: record.roomName?.trim() || '群聊房间',
    inviterDisplayName: record.creatorDisplayName?.trim() || fallbackInviterName(record.creatorWebId),
    memberCount: Math.max(1, record.memberCount),
    superAgentCount: Math.max(0, record.superAgentCount),
    allowSuperAgentJoin: record.allowSuperAgentJoin,
    joinMode: record.joinMode,
    expiresAt: record.expiresAt,
    maxUses: record.maxUses,
    remainingUses,
  };
}

function fallbackInviterName(webId: string): string {
  try {
    const parsed = new URL(webId);
    const segment = parsed.pathname.split('/').filter(Boolean)[0];
    return segment && segment.length <= 40 ? segment : '群主';
  } catch {
    return '群主';
  }
}

function validateCreateInput(input: CreateRoomInviteInput, now: number): {
  storage: string;
  joinMode: MatrixInviteJoinMode;
  expiresAt: number | null;
  maxUses: number | null;
  allowSuperAgentJoin: boolean;
  memberCount: number;
  superAgentCount: number;
} {
  const storage = canonicalStorageRoot(input.storage);
  if (!storage) {
    throw new MatrixError(400, 'M_BAD_JSON', 'Invite storage must be a canonical HTTP(S) root');
  }
  if (!input.roomId || !input.creatorWebId) {
    throw new MatrixError(400, 'M_BAD_JSON', 'roomId and creatorWebId are required');
  }

  const joinMode: MatrixInviteJoinMode = input.joinMode ?? 'owner_approval';
  if (joinMode !== 'auto_grant' && joinMode !== 'owner_approval') {
    throw new MatrixError(400, 'M_BAD_JSON', 'joinMode must be auto_grant or owner_approval');
  }

  let expiresAt: number | null;
  if (input.expiresInSeconds === null) {
    if (joinMode === 'auto_grant') {
      throw new MatrixError(
        400,
        'M_BAD_JSON',
        `auto_grant invites require a finite expiresInSeconds between ${MIN_INVITE_EXPIRES_IN_SECONDS} and ${MAX_INVITE_EXPIRES_IN_SECONDS}`,
      );
    }
    expiresAt = null;
  } else {
    const seconds = input.expiresInSeconds ?? DEFAULT_INVITE_EXPIRES_IN_SECONDS;
    if (!Number.isSafeInteger(seconds) || seconds < MIN_INVITE_EXPIRES_IN_SECONDS || seconds > MAX_INVITE_EXPIRES_IN_SECONDS) {
      throw new MatrixError(
        400,
        'M_BAD_JSON',
        `expiresInSeconds must be an integer between ${MIN_INVITE_EXPIRES_IN_SECONDS} and ${MAX_INVITE_EXPIRES_IN_SECONDS}, or null`,
      );
    }
    expiresAt = now + seconds * 1000;
  }

  let maxUses: number | null = null;
  if (input.maxUses === null) {
    if (joinMode === 'auto_grant') {
      throw new MatrixError(
        400,
        'M_BAD_JSON',
        `auto_grant invites require a finite maxUses between 1 and ${MAX_INVITE_MAX_USES}`,
      );
    }
    maxUses = null;
  } else if (input.maxUses === undefined) {
    maxUses = joinMode === 'auto_grant' ? DEFAULT_AUTO_GRANT_MAX_USES : null;
  } else {
    if (!Number.isSafeInteger(input.maxUses) || input.maxUses < 1 || input.maxUses > MAX_INVITE_MAX_USES) {
      throw new MatrixError(400, 'M_BAD_JSON', `maxUses must be an integer between 1 and ${MAX_INVITE_MAX_USES}, or null`);
    }
    maxUses = input.maxUses;
  }

  return {
    storage,
    joinMode,
    expiresAt,
    maxUses,
    allowSuperAgentJoin: input.allowSuperAgentJoin ?? true,
    memberCount: Math.max(1, Math.floor(input.memberCount ?? 1)),
    superAgentCount: Math.max(0, Math.floor(input.superAgentCount ?? 0)),
  };
}

function assertUsableForRedeem(
  invite: MatrixRoomInviteRecord,
  now: number,
  options: { allowExhausted?: boolean } = {},
): void {
  const status = computeInviteStatus(invite, now);
  if (status === 'revoked') {
    throw new MatrixError(410, 'M_INVITE_REVOKED', 'Invite link has been revoked');
  }
  if (status === 'expired') {
    throw new MatrixError(410, 'M_INVITE_EXPIRED', 'Invite link has expired');
  }
  if (status === 'exhausted' && !options.allowExhausted) {
    throw new MatrixError(409, 'M_CONFLICT', 'Invite link has reached its maximum number of uses');
  }
}

/** Isolated tests only; production uses {@link SqlMatrixRoomInviteStore}. */
export class InMemoryMatrixRoomInviteStore implements MatrixRoomInviteStore {
  private readonly invites = new Map<string, MatrixRoomInviteRecord & { tokenHash: string }>();
  private readonly redemptions: MatrixRoomInviteRedemption[] = [];

  public constructor(private readonly now: () => number = () => Date.now()) {}

  public async createInvite(input: CreateRoomInviteInput): Promise<CreatedRoomInvite> {
    const createdAt = this.now();
    const validated = validateCreateInput(input, createdAt);
    const token = generateInviteToken();
    const inviteId = `inv_${randomBytes(12).toString('hex')}`;
    const record: MatrixRoomInviteRecord & { tokenHash: string } = {
      inviteId,
      tokenHash: hashInviteToken(token),
      storage: validated.storage,
      roomId: input.roomId,
      roomName: input.roomName,
      creatorWebId: input.creatorWebId,
      creatorDisplayName: input.creatorDisplayName,
      memberCount: validated.memberCount,
      superAgentCount: validated.superAgentCount,
      allowSuperAgentJoin: validated.allowSuperAgentJoin,
      joinMode: validated.joinMode,
      maxUses: validated.maxUses,
      usesCount: 0,
      expiresAt: validated.expiresAt,
      revokedAt: null,
      createdAt,
    };
    this.invites.set(inviteId, record);
    return { invite: toInvitePublicView(record, createdAt), token };
  }

  public async listInvitesForRoom(storage: string, roomId: string): Promise<MatrixRoomInvitePublicView[]> {
    const canonical = canonicalStorageRoot(storage);
    const now = this.now();
    return [...this.invites.values()]
      .filter(item => item.storage === canonical && item.roomId === roomId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(item => toInvitePublicView(item, now));
  }

  public async listRedemptionsForRoom(storage: string, roomId: string): Promise<MatrixRoomInviteRedemption[]> {
    const canonical = canonicalStorageRoot(storage);
    const inviteIds = new Set(
      [...this.invites.values()]
        .filter(item => item.storage === canonical && item.roomId === roomId)
        .map(item => item.inviteId),
    );
    return this.redemptions
      .filter(item => inviteIds.has(item.inviteId))
      .sort((a, b) => b.redeemedAt - a.redeemedAt)
      .map(item => ({ ...item }));
  }

  public async revokeInvite(storage: string, roomId: string, inviteId: string): Promise<MatrixRoomInvitePublicView> {
    const canonical = canonicalStorageRoot(storage);
    const item = this.invites.get(inviteId);
    if (!item || item.storage !== canonical || item.roomId !== roomId) {
      throw new MatrixError(404, 'M_NOT_FOUND', 'Invite not found');
    }
    const now = this.now();
    if (item.revokedAt === null) {
      item.revokedAt = now;
    }
    return toInvitePublicView(item, now);
  }

  public async getInviteByToken(token: string): Promise<MatrixRoomInviteRecord | undefined> {
    if (!token || typeof token !== 'string') return undefined;
    const hash = hashInviteToken(token);
    for (const item of this.invites.values()) {
      if (item.tokenHash === hash && verifyInviteTokenHash(token, item.tokenHash)) {
        const { tokenHash: _hidden, ...record } = item;
        return { ...record };
      }
    }
    return undefined;
  }

  public async getInvitePreview(token: string): Promise<MatrixRoomInvitePreview | undefined> {
    const record = await this.getInviteByToken(token);
    return record ? toInvitePreview(record, this.now()) : undefined;
  }

  public async consumeAndRecordRedemption(input: {
    token: string;
    redeemerWebId: string;
    redeemerMatrixUserId: string;
    memberType: MatrixInviteMemberType;
    superAgentUri?: string;
    status: MatrixInviteRedemptionStatus;
    now?: number;
  }): Promise<{
    invite: MatrixRoomInviteRecord;
    redemption: MatrixRoomInviteRedemption;
    alreadyRedeemed: boolean;
  }> {
    const timestamp = input.now ?? this.now();
    const record = await this.getInviteByToken(input.token);
    if (!record) {
      throw new MatrixError(404, 'M_NOT_FOUND', 'Invite not found');
    }
    const stored = this.invites.get(record.inviteId)!;
    const existing = this.redemptions.find(
      item => item.inviteId === record.inviteId
        && item.redeemerWebId === input.redeemerWebId
        && item.memberType === input.memberType,
    );
    if (existing) {
      const { tokenHash: _hidden, ...publicRecord } = stored;
      return { invite: { ...publicRecord }, redemption: { ...existing }, alreadyRedeemed: true };
    }
    const companionHuman = input.memberType === 'superagent' && this.redemptions.some(
      item => item.inviteId === record.inviteId
        && item.redeemerWebId === input.redeemerWebId
        && item.memberType === 'human',
    );
    assertUsableForRedeem(stored, timestamp, { allowExhausted: companionHuman });
    if (input.memberType === 'human') {
      stored.usesCount += 1;
    }
    const redemption: MatrixRoomInviteRedemption = {
      redemptionId: `red_${randomBytes(12).toString('hex')}`,
      inviteId: stored.inviteId,
      redeemerWebId: input.redeemerWebId,
      redeemerMatrixUserId: input.redeemerMatrixUserId,
      memberType: input.memberType,
      ...(input.superAgentUri ? { superAgentUri: input.superAgentUri } : {}),
      status: input.status,
      redeemedAt: timestamp,
    };
    this.redemptions.push(redemption);
    const { tokenHash: _hidden, ...publicRecord } = stored;
    return { invite: { ...publicRecord }, redemption: { ...redemption }, alreadyRedeemed: false };
  }

  public async updateRedemptionStatus(redemptionId: string, status: MatrixInviteRedemptionStatus): Promise<void> {
    const existing = this.redemptions.find(item => item.redemptionId === redemptionId);
    if (existing) existing.status = status;
  }

  public async updateRoomCounts(storage: string, roomId: string, memberCount: number, superAgentCount: number): Promise<void> {
    const canonical = canonicalStorageRoot(storage);
    for (const item of this.invites.values()) {
      if (item.storage === canonical && item.roomId === roomId) {
        item.memberCount = Math.max(1, Math.floor(memberCount));
        item.superAgentCount = Math.max(0, Math.floor(superAgentCount));
      }
    }
  }
}

interface InviteRow {
  invite_id: string;
  token_hash: string;
  storage: string;
  room_id: string;
  room_name?: string | null;
  creator_web_id: string;
  creator_display_name?: string | null;
  member_count: number | string;
  super_agent_count: number | string;
  allow_super_agent_join: number | boolean;
  join_mode?: string | null;
  max_uses: number | string | null;
  uses_count: number | string;
  expires_at: number | string | null;
  revoked_at: number | string | null;
  created_at: number | string;
}

interface RedemptionRow {
  redemption_id: string;
  invite_id: string;
  redeemer_web_id: string;
  redeemer_matrix_user_id: string;
  member_type: string;
  super_agent_uri?: string | null;
  status: string;
  redeemed_at: number | string;
}

export class SqlMatrixRoomInviteStore implements MatrixRoomInviteStore {
  private initialization?: Promise<void>;

  public constructor(
    private readonly db: IdentityDatabase,
    private readonly now: () => number = () => Date.now(),
  ) {}

  public async createInvite(input: CreateRoomInviteInput): Promise<CreatedRoomInvite> {
    await this.ensureInitialized();
    const createdAt = this.now();
    const validated = validateCreateInput(input, createdAt);
    const token = generateInviteToken();
    const tokenHash = hashInviteToken(token);
    const inviteId = `inv_${randomBytes(12).toString('hex')}`;
    const allowFlag = validated.allowSuperAgentJoin ? 1 : 0;

    await executeStatement(this.db, sql`
      INSERT INTO xpod_matrix_room_invites (
        invite_id, token_hash, storage, room_id, room_name, creator_web_id,
        creator_display_name, member_count, super_agent_count, allow_super_agent_join,
        join_mode, max_uses, uses_count, expires_at, revoked_at, created_at
      ) VALUES (
        ${inviteId}, ${tokenHash}, ${validated.storage}, ${input.roomId}, ${input.roomName ?? null},
        ${input.creatorWebId}, ${input.creatorDisplayName ?? null}, ${validated.memberCount},
        ${validated.superAgentCount}, ${allowFlag}, ${validated.joinMode}, ${validated.maxUses}, 0,
        ${validated.expiresAt}, NULL, ${createdAt}
      )
    `);

    const record: MatrixRoomInviteRecord = {
      inviteId,
      storage: validated.storage,
      roomId: input.roomId,
      ...(input.roomName ? { roomName: input.roomName } : {}),
      creatorWebId: input.creatorWebId,
      ...(input.creatorDisplayName ? { creatorDisplayName: input.creatorDisplayName } : {}),
      memberCount: validated.memberCount,
      superAgentCount: validated.superAgentCount,
      allowSuperAgentJoin: validated.allowSuperAgentJoin,
      joinMode: validated.joinMode,
      maxUses: validated.maxUses,
      usesCount: 0,
      expiresAt: validated.expiresAt,
      revokedAt: null,
      createdAt,
    };
    return { invite: toInvitePublicView(record, createdAt), token };
  }

  public async listInvitesForRoom(storage: string, roomId: string): Promise<MatrixRoomInvitePublicView[]> {
    await this.ensureInitialized();
    const canonical = canonicalStorageRoot(storage);
    if (!canonical) return [];
    const now = this.now();
    const result = await executeQuery<InviteRow>(this.db, sql`
      SELECT invite_id, token_hash, storage, room_id, room_name, creator_web_id,
             creator_display_name, member_count, super_agent_count, allow_super_agent_join,
             join_mode, max_uses, uses_count, expires_at, revoked_at, created_at
      FROM xpod_matrix_room_invites
      WHERE storage = ${canonical} AND room_id = ${roomId}
      ORDER BY created_at DESC
      LIMIT 200
    `);
    return result.rows.map(row => toInvitePublicView(this.rowToInvite(row), now));
  }

  public async listRedemptionsForRoom(storage: string, roomId: string): Promise<MatrixRoomInviteRedemption[]> {
    await this.ensureInitialized();
    const canonical = canonicalStorageRoot(storage);
    if (!canonical) return [];
    const result = await executeQuery<RedemptionRow>(this.db, sql`
      SELECT r.redemption_id, r.invite_id, r.redeemer_web_id, r.redeemer_matrix_user_id,
             r.member_type, r.super_agent_uri, r.status, r.redeemed_at
      FROM xpod_matrix_room_invite_redemptions r
      INNER JOIN xpod_matrix_room_invites i ON i.invite_id = r.invite_id
      WHERE i.storage = ${canonical} AND i.room_id = ${roomId}
      ORDER BY r.redeemed_at DESC
      LIMIT 200
    `);
    return result.rows.map(row => this.rowToRedemption(row));
  }

  public async revokeInvite(storage: string, roomId: string, inviteId: string): Promise<MatrixRoomInvitePublicView> {
    await this.ensureInitialized();
    const canonical = canonicalStorageRoot(storage);
    if (!canonical) throw new MatrixError(404, 'M_NOT_FOUND', 'Invite not found');
    const now = this.now();
    await executeStatement(this.db, sql`
      UPDATE xpod_matrix_room_invites
      SET revoked_at = COALESCE(revoked_at, ${now})
      WHERE invite_id = ${inviteId} AND storage = ${canonical} AND room_id = ${roomId}
    `);
    const result = await executeQuery<InviteRow>(this.db, sql`
      SELECT invite_id, token_hash, storage, room_id, room_name, creator_web_id,
             creator_display_name, member_count, super_agent_count, allow_super_agent_join,
             join_mode, max_uses, uses_count, expires_at, revoked_at, created_at
      FROM xpod_matrix_room_invites
      WHERE invite_id = ${inviteId} AND storage = ${canonical} AND room_id = ${roomId}
      LIMIT 1
    `);
    const row = result.rows[0];
    if (!row) throw new MatrixError(404, 'M_NOT_FOUND', 'Invite not found');
    return toInvitePublicView(this.rowToInvite(row), now);
  }

  public async getInviteByToken(token: string): Promise<MatrixRoomInviteRecord | undefined> {
    await this.ensureInitialized();
    const row = await this.findRowByToken(token);
    return row ? this.rowToInvite(row) : undefined;
  }

  public async getInvitePreview(token: string): Promise<MatrixRoomInvitePreview | undefined> {
    const record = await this.getInviteByToken(token);
    return record ? toInvitePreview(record, this.now()) : undefined;
  }

  public async consumeAndRecordRedemption(input: {
    token: string;
    redeemerWebId: string;
    redeemerMatrixUserId: string;
    memberType: MatrixInviteMemberType;
    superAgentUri?: string;
    status: MatrixInviteRedemptionStatus;
    now?: number;
  }): Promise<{
    invite: MatrixRoomInviteRecord;
    redemption: MatrixRoomInviteRedemption;
    alreadyRedeemed: boolean;
  }> {
    await this.ensureInitialized();
    const timestamp = input.now ?? this.now();
    const row = await this.findRowByToken(input.token);
    if (!row) {
      throw new MatrixError(404, 'M_NOT_FOUND', 'Invite not found');
    }
    const existingResult = await executeQuery<RedemptionRow>(this.db, sql`
      SELECT redemption_id, invite_id, redeemer_web_id, redeemer_matrix_user_id,
             member_type, super_agent_uri, status, redeemed_at
      FROM xpod_matrix_room_invite_redemptions
      WHERE invite_id = ${row.invite_id}
        AND redeemer_web_id = ${input.redeemerWebId}
        AND member_type = ${input.memberType}
      LIMIT 1
    `);
    if (existingResult.rows[0]) {
      return {
        invite: this.rowToInvite(row),
        redemption: this.rowToRedemption(existingResult.rows[0]),
        alreadyRedeemed: true,
      };
    }

    let companionHuman = false;
    if (input.memberType === 'superagent') {
      const humanRow = await executeQuery<{ present: number }>(this.db, sql`
        SELECT 1 AS present FROM xpod_matrix_room_invite_redemptions
        WHERE invite_id = ${row.invite_id}
          AND redeemer_web_id = ${input.redeemerWebId}
          AND member_type = 'human'
        LIMIT 1
      `);
      companionHuman = humanRow.rows.length > 0;
    }
    assertUsableForRedeem(this.rowToInvite(row), timestamp, { allowExhausted: companionHuman });

    if (input.memberType === 'human') {
      // Atomic conditional increment prevents concurrent requests from exceeding max_uses.
      const updated = await executeQuery<{ invite_id: string }>(this.db, sql`
        UPDATE xpod_matrix_room_invites
        SET uses_count = uses_count + 1
        WHERE invite_id = ${row.invite_id}
          AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > ${timestamp})
          AND (max_uses IS NULL OR uses_count < max_uses)
        RETURNING invite_id
      `);
      if (updated.rows.length === 0) {
        const refreshed = await this.findRowByToken(input.token);
        if (refreshed) assertUsableForRedeem(this.rowToInvite(refreshed), timestamp);
        throw new MatrixError(409, 'M_CONFLICT', 'Invite link can no longer be redeemed');
      }
    }

    const redemptionId = `red_${randomBytes(12).toString('hex')}`;
    await executeStatement(this.db, sql`
      INSERT INTO xpod_matrix_room_invite_redemptions (
        redemption_id, invite_id, redeemer_web_id, redeemer_matrix_user_id,
        member_type, super_agent_uri, status, redeemed_at
      ) VALUES (
        ${redemptionId}, ${row.invite_id}, ${input.redeemerWebId}, ${input.redeemerMatrixUserId},
        ${input.memberType}, ${input.superAgentUri ?? null}, ${input.status}, ${timestamp}
      )
      ON CONFLICT (invite_id, redeemer_web_id, member_type) DO NOTHING
    `);

    const finalInviteRow = await this.findRowByToken(input.token);
    const redemptionResult = await executeQuery<RedemptionRow>(this.db, sql`
      SELECT redemption_id, invite_id, redeemer_web_id, redeemer_matrix_user_id,
             member_type, super_agent_uri, status, redeemed_at
      FROM xpod_matrix_room_invite_redemptions
      WHERE invite_id = ${row.invite_id}
        AND redeemer_web_id = ${input.redeemerWebId}
        AND member_type = ${input.memberType}
      LIMIT 1
    `);
    const finalRedemption = redemptionResult.rows[0];
    if (!finalInviteRow || !finalRedemption) {
      throw new Error('Matrix room invite redemption disappeared');
    }
    return {
      invite: this.rowToInvite(finalInviteRow),
      redemption: this.rowToRedemption(finalRedemption),
      alreadyRedeemed: finalRedemption.redemption_id !== redemptionId,
    };
  }

  public async updateRedemptionStatus(redemptionId: string, status: MatrixInviteRedemptionStatus): Promise<void> {
    await this.ensureInitialized();
    await executeStatement(this.db, sql`
      UPDATE xpod_matrix_room_invite_redemptions
      SET status = ${status}
      WHERE redemption_id = ${redemptionId}
    `);
  }

  public async updateRoomCounts(storage: string, roomId: string, memberCount: number, superAgentCount: number): Promise<void> {
    await this.ensureInitialized();
    const canonical = canonicalStorageRoot(storage);
    if (!canonical) return;
    await executeStatement(this.db, sql`
      UPDATE xpod_matrix_room_invites
      SET member_count = ${Math.max(1, Math.floor(memberCount))},
          super_agent_count = ${Math.max(0, Math.floor(superAgentCount))}
      WHERE storage = ${canonical} AND room_id = ${roomId}
    `);
  }

  private async findRowByToken(token: string): Promise<InviteRow | undefined> {
    if (!token || typeof token !== 'string' || token.length > 256) return undefined;
    const hash = hashInviteToken(token);
    const result = await executeQuery<InviteRow>(this.db, sql`
      SELECT invite_id, token_hash, storage, room_id, room_name, creator_web_id,
             creator_display_name, member_count, super_agent_count, allow_super_agent_join,
             join_mode, max_uses, uses_count, expires_at, revoked_at, created_at
      FROM xpod_matrix_room_invites
      WHERE token_hash = ${hash}
      LIMIT 1
    `);
    const row = result.rows[0];
    if (!row || !verifyInviteTokenHash(token, row.token_hash)) return undefined;
    return row;
  }

  private rowToInvite(row: InviteRow): MatrixRoomInviteRecord {
    return {
      inviteId: row.invite_id,
      storage: row.storage,
      roomId: row.room_id,
      ...(row.room_name ? { roomName: row.room_name } : {}),
      creatorWebId: row.creator_web_id,
      ...(row.creator_display_name ? { creatorDisplayName: row.creator_display_name } : {}),
      memberCount: Number(row.member_count),
      superAgentCount: Number(row.super_agent_count),
      allowSuperAgentJoin: row.allow_super_agent_join === true || Number(row.allow_super_agent_join) === 1,
      joinMode: row.join_mode === 'auto_grant' ? 'auto_grant' : 'owner_approval',
      maxUses: row.max_uses === null ? null : Number(row.max_uses),
      usesCount: Number(row.uses_count),
      expiresAt: row.expires_at === null ? null : Number(row.expires_at),
      revokedAt: row.revoked_at === null ? null : Number(row.revoked_at),
      createdAt: Number(row.created_at),
    };
  }

  private rowToRedemption(row: RedemptionRow): MatrixRoomInviteRedemption {
    return {
      redemptionId: row.redemption_id,
      inviteId: row.invite_id,
      redeemerWebId: row.redeemer_web_id,
      redeemerMatrixUserId: row.redeemer_matrix_user_id,
      memberType: row.member_type === 'superagent' ? 'superagent' : 'human',
      ...(row.super_agent_uri ? { superAgentUri: row.super_agent_uri } : {}),
      status: row.status === 'joined' ? 'joined' : 'pending_acl',
      redeemedAt: Number(row.redeemed_at),
    };
  }

  private ensureInitialized(): Promise<void> {
    if (!this.initialization) {
      this.initialization = this.initialize().catch((error: unknown) => {
        this.initialization = undefined;
        throw error;
      });
    }
    return this.initialization;
  }

  private async initialize(): Promise<void> {
    if (isDatabaseSqlite(this.db)) {
      await this.createTables(this.db);
      return;
    }
    await executeQuery(this.db, sql`SELECT 1`);
    await this.db.transaction(async (transaction: IdentityDatabase): Promise<void> => {
      await executeQuery(transaction, sql`SELECT pg_advisory_xact_lock(hashtext('xpod_matrix_invites_schema'))`);
      await this.createTables(transaction);
    });
  }

  private async createTables(db: IdentityDatabase): Promise<void> {
    await executeStatement(db, sql`
      CREATE TABLE IF NOT EXISTS xpod_matrix_room_invites (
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
        join_mode TEXT NOT NULL DEFAULT 'owner_approval',
        max_uses INTEGER,
        uses_count INTEGER NOT NULL DEFAULT 0,
        expires_at BIGINT,
        revoked_at BIGINT,
        created_at BIGINT NOT NULL
      )
    `);
    await executeStatement(db, sql`
      CREATE INDEX IF NOT EXISTS xpod_matrix_room_invites_room
      ON xpod_matrix_room_invites (storage, room_id, created_at)
    `);
    await this.ensureJoinModeColumn(db);
    await executeStatement(db, sql`
      CREATE TABLE IF NOT EXISTS xpod_matrix_room_invite_redemptions (
        redemption_id TEXT PRIMARY KEY,
        invite_id TEXT NOT NULL,
        redeemer_web_id TEXT NOT NULL,
        redeemer_matrix_user_id TEXT NOT NULL,
        member_type TEXT NOT NULL,
        super_agent_uri TEXT,
        status TEXT NOT NULL,
        redeemed_at BIGINT NOT NULL,
        UNIQUE (invite_id, redeemer_web_id, member_type)
      )
    `);
    await executeStatement(db, sql`
      CREATE INDEX IF NOT EXISTS xpod_matrix_room_invite_redemptions_invite
      ON xpod_matrix_room_invite_redemptions (invite_id, redeemed_at)
    `);
  }

  private async ensureJoinModeColumn(db: IdentityDatabase): Promise<void> {
    if (isDatabaseSqlite(db)) {
      const cols = await executeQuery<{ name: string }>(
        db,
        sql`PRAGMA table_info(xpod_matrix_room_invites)`,
      );
      if (cols.rows.some(col => col.name === 'join_mode')) return;
      await executeStatement(
        db,
        sql`ALTER TABLE xpod_matrix_room_invites ADD COLUMN join_mode TEXT NOT NULL DEFAULT 'owner_approval'`,
      );
      return;
    }
    await executeStatement(
      db,
      sql`ALTER TABLE xpod_matrix_room_invites ADD COLUMN IF NOT EXISTS join_mode TEXT NOT NULL DEFAULT 'owner_approval'`,
    );
  }
}
