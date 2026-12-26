import { randomBytes } from 'node:crypto';
import Redis from 'ioredis';

export type CliDeviceRole = 'workstation' | 'controller';

export type CliDeviceAuthStatus = 'pending' | 'approved' | 'denied';

export interface CliDeviceApprovedPayload {
  baseUrl: string;
  webId: string;
  podUrl?: string;
  clientId: string;
  clientSecret: string;
}

export interface CliDeviceAuthSession {
  deviceCode: string;
  userCode: string;
  deviceName?: string;
  deviceRole: CliDeviceRole;
  hostname?: string;
  status: CliDeviceAuthStatus;
  createdAt: number;
  expiresAt: number;
  intervalSeconds: number;
  lastPolledAt?: number;
  expectedWebId?: string;
  expectedPodUrl?: string;
  inviteId?: string;
  approvedPayload?: CliDeviceApprovedPayload;
}

export interface CreateDeviceAuthInput {
  deviceName?: string;
  deviceRole?: CliDeviceRole;
  hostname?: string;
  expiresInSeconds?: number;
  intervalSeconds?: number;
  expectedWebId?: string;
  expectedPodUrl?: string;
  inviteId?: string;
}

export type ConsumeDeviceTokenResult =
  | { status: 'authorization_pending'; interval: number }
  | { status: 'slow_down'; interval: number }
  | { status: 'expired_token' }
  | { status: 'access_denied' }
  | { status: 'approved'; payload: CliDeviceApprovedPayload };

export interface CliDeviceAuthStore {
  create(input: CreateDeviceAuthInput): Promise<CliDeviceAuthSession>;
  findByUserCode(userCode: string): Promise<CliDeviceAuthSession | undefined>;
  approveByUserCode(userCode: string, payload: CliDeviceApprovedPayload): Promise<boolean>;
  denyByUserCode(userCode: string): Promise<boolean>;
  pollToken(deviceCode: string): Promise<ConsumeDeviceTokenResult>;
  close?(): Promise<void> | void;
}

const USER_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DEFAULT_EXPIRES_IN_SECONDS = 600;
const DEFAULT_INTERVAL_SECONDS = 5;
const SLOW_DOWN_INCREMENT_SECONDS = 5;
const MAX_PENDING_SESSIONS = 10_000;

export function normalizeUserCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function formatUserCode(normalized: string): string {
  if (normalized.length !== 8) {
    return normalized;
  }
  return `${normalized.slice(0, 4)}-${normalized.slice(4)}`;
}

export function generateUserCode(): string {
  const bytes = randomBytes(8);
  let chars = '';
  for (let i = 0; i < 8; i += 1) {
    chars += USER_CODE_ALPHABET[bytes[i]! % USER_CODE_ALPHABET.length];
  }
  return formatUserCode(chars);
}

export function generateDeviceCode(): string {
  return randomBytes(32).toString('base64url');
}

function sanitizeOptionalText(raw: string | undefined, maxLength: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLength);
  return cleaned || undefined;
}

function normalizeDeviceRole(role: string | undefined): CliDeviceRole {
  return role === 'controller' ? 'controller' : 'workstation';
}

export class MemoryCliDeviceAuthStore implements CliDeviceAuthStore {
  private readonly byDeviceCode = new Map<string, CliDeviceAuthSession>();
  private readonly deviceCodeByUserCode = new Map<string, string>();
  private readonly now: () => number;

  public constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  public async create(input: CreateDeviceAuthInput): Promise<CliDeviceAuthSession> {
    this.evictExpired();
    if (this.byDeviceCode.size >= MAX_PENDING_SESSIONS) {
      const oldestKey = this.byDeviceCode.keys().next().value;
      if (oldestKey) {
        this.deleteByDeviceCode(oldestKey);
      }
    }

    const now = this.now();
    const expiresInSeconds = Math.max(60, Math.min(1800, input.expiresInSeconds ?? DEFAULT_EXPIRES_IN_SECONDS));
    const intervalSeconds = Math.max(1, Math.min(30, input.intervalSeconds ?? DEFAULT_INTERVAL_SECONDS));

    let userCode = generateUserCode();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if (!this.deviceCodeByUserCode.has(normalizeUserCode(userCode))) {
        break;
      }
      userCode = generateUserCode();
    }

    const session: CliDeviceAuthSession = {
      deviceCode: generateDeviceCode(),
      userCode,
      deviceName: sanitizeOptionalText(input.deviceName, 80),
      deviceRole: normalizeDeviceRole(input.deviceRole),
      hostname: sanitizeOptionalText(input.hostname, 120),
      status: 'pending',
      createdAt: now,
      expiresAt: now + expiresInSeconds * 1_000,
      intervalSeconds,
      ...(input.expectedWebId ? { expectedWebId: input.expectedWebId } : {}),
      ...(input.expectedPodUrl ? { expectedPodUrl: input.expectedPodUrl } : {}),
      ...(input.inviteId ? { inviteId: input.inviteId } : {}),
    };

    this.byDeviceCode.set(session.deviceCode, session);
    this.deviceCodeByUserCode.set(normalizeUserCode(session.userCode), session.deviceCode);
    return { ...session };
  }

  public async findByUserCode(rawUserCode: string): Promise<CliDeviceAuthSession | undefined> {
    const normalized = normalizeUserCode(rawUserCode);
    if (normalized.length !== 8) return undefined;
    const deviceCode = this.deviceCodeByUserCode.get(normalized);
    if (!deviceCode) return undefined;
    const session = this.byDeviceCode.get(deviceCode);
    if (!session) {
      this.deviceCodeByUserCode.delete(normalized);
      return undefined;
    }
    if (this.now() >= session.expiresAt) {
      this.deleteByDeviceCode(deviceCode);
      return undefined;
    }
    return { ...session };
  }

  public async approveByUserCode(rawUserCode: string, payload: CliDeviceApprovedPayload): Promise<boolean> {
    const normalized = normalizeUserCode(rawUserCode);
    const deviceCode = this.deviceCodeByUserCode.get(normalized);
    if (!deviceCode) return false;
    const session = this.byDeviceCode.get(deviceCode);
    if (!session || this.now() >= session.expiresAt || session.status !== 'pending') {
      if (session && this.now() >= session.expiresAt) {
        this.deleteByDeviceCode(deviceCode);
      }
      return false;
    }
    session.status = 'approved';
    session.approvedPayload = { ...payload };
    // Keep a bounded pickup window after approval so credentials never linger.
    session.expiresAt = Math.min(session.expiresAt, this.now() + 120_000);
    return true;
  }

  public async denyByUserCode(rawUserCode: string): Promise<boolean> {
    const normalized = normalizeUserCode(rawUserCode);
    const deviceCode = this.deviceCodeByUserCode.get(normalized);
    if (!deviceCode) return false;
    const session = this.byDeviceCode.get(deviceCode);
    if (!session || this.now() >= session.expiresAt || session.status !== 'pending') {
      return false;
    }
    session.status = 'denied';
    return true;
  }

  public async pollToken(deviceCode: string): Promise<ConsumeDeviceTokenResult> {
    if (!deviceCode || deviceCode.length > 256) {
      return { status: 'expired_token' };
    }
    const session = this.byDeviceCode.get(deviceCode);
    if (!session) {
      return { status: 'expired_token' };
    }
    const now = this.now();
    if (now >= session.expiresAt) {
      this.deleteByDeviceCode(deviceCode);
      return { status: 'expired_token' };
    }
    if (session.status === 'denied') {
      this.deleteByDeviceCode(deviceCode);
      return { status: 'access_denied' };
    }
    if (session.status === 'approved' && session.approvedPayload) {
      const payload = { ...session.approvedPayload };
      // Strict one-time consumption.
      this.deleteByDeviceCode(deviceCode);
      return { status: 'approved', payload };
    }
    if (session.lastPolledAt !== undefined && now - session.lastPolledAt < session.intervalSeconds * 1_000) {
      session.intervalSeconds = Math.min(30, session.intervalSeconds + SLOW_DOWN_INCREMENT_SECONDS);
      session.lastPolledAt = now;
      return { status: 'slow_down', interval: session.intervalSeconds };
    }
    session.lastPolledAt = now;
    return { status: 'authorization_pending', interval: session.intervalSeconds };
  }

  private deleteByDeviceCode(deviceCode: string): void {
    const session = this.byDeviceCode.get(deviceCode);
    this.byDeviceCode.delete(deviceCode);
    if (session) {
      this.deviceCodeByUserCode.delete(normalizeUserCode(session.userCode));
    }
  }

  private evictExpired(): void {
    const now = this.now();
    for (const [deviceCode, session] of this.byDeviceCode) {
      if (now >= session.expiresAt) {
        this.deleteByDeviceCode(deviceCode);
      }
    }
  }
}

export class RedisCliDeviceAuthStore implements CliDeviceAuthStore {
  private readonly redis: Redis;
  private readonly prefix: string;

  public constructor(redisUrl: string, prefix = 'xpod:cli-device-auth:') {
    this.redis = new Redis(redisUrl, { lazyConnect: false, maxRetriesPerRequest: 2 });
    this.prefix = prefix;
  }

  private deviceKey(deviceCode: string): string {
    return `${this.prefix}device:${deviceCode}`;
  }

  private userKey(normalizedUserCode: string): string {
    return `${this.prefix}user:${normalizedUserCode}`;
  }

  public async create(input: CreateDeviceAuthInput): Promise<CliDeviceAuthSession> {
    const now = Date.now();
    const expiresInSeconds = Math.max(60, Math.min(1800, input.expiresInSeconds ?? DEFAULT_EXPIRES_IN_SECONDS));
    const intervalSeconds = Math.max(1, Math.min(30, input.intervalSeconds ?? DEFAULT_INTERVAL_SECONDS));
    const userCode = generateUserCode();
    const session: CliDeviceAuthSession = {
      deviceCode: generateDeviceCode(),
      userCode,
      deviceName: sanitizeOptionalText(input.deviceName, 80),
      deviceRole: normalizeDeviceRole(input.deviceRole),
      hostname: sanitizeOptionalText(input.hostname, 120),
      status: 'pending',
      createdAt: now,
      expiresAt: now + expiresInSeconds * 1_000,
      intervalSeconds,
      ...(input.expectedWebId ? { expectedWebId: input.expectedWebId } : {}),
      ...(input.expectedPodUrl ? { expectedPodUrl: input.expectedPodUrl } : {}),
      ...(input.inviteId ? { inviteId: input.inviteId } : {}),
    };
    const normalized = normalizeUserCode(userCode);
    await this.redis
      .multi()
      .set(this.deviceKey(session.deviceCode), JSON.stringify(session), 'EX', expiresInSeconds)
      .set(this.userKey(normalized), session.deviceCode, 'EX', expiresInSeconds)
      .exec();
    return session;
  }

  public async findByUserCode(rawUserCode: string): Promise<CliDeviceAuthSession | undefined> {
    const normalized = normalizeUserCode(rawUserCode);
    if (normalized.length !== 8) return undefined;
    const deviceCode = await this.redis.get(this.userKey(normalized));
    if (!deviceCode) return undefined;
    const raw = await this.redis.get(this.deviceKey(deviceCode));
    if (!raw) return undefined;
    const session = JSON.parse(raw) as CliDeviceAuthSession;
    if (Date.now() >= session.expiresAt) return undefined;
    return session;
  }

  public async approveByUserCode(rawUserCode: string, payload: CliDeviceApprovedPayload): Promise<boolean> {
    const session = await this.findByUserCode(rawUserCode);
    if (!session || session.status !== 'pending') return false;
    const now = Date.now();
    const expiresAt = Math.min(session.expiresAt, now + 120_000);
    const ttlSeconds = Math.max(1, Math.ceil((expiresAt - now) / 1_000));
    const updated: CliDeviceAuthSession = {
      ...session,
      status: 'approved',
      expiresAt,
      approvedPayload: { ...payload },
    };
    await this.redis
      .multi()
      .set(this.deviceKey(session.deviceCode), JSON.stringify(updated), 'EX', ttlSeconds)
      .del(this.userKey(normalizeUserCode(session.userCode)))
      .exec();
    return true;
  }

  public async denyByUserCode(rawUserCode: string): Promise<boolean> {
    const session = await this.findByUserCode(rawUserCode);
    if (!session || session.status !== 'pending') return false;
    const ttlSeconds = Math.max(1, Math.ceil((session.expiresAt - Date.now()) / 1_000));
    const updated: CliDeviceAuthSession = { ...session, status: 'denied' };
    await this.redis
      .multi()
      .set(this.deviceKey(session.deviceCode), JSON.stringify(updated), 'EX', ttlSeconds)
      .del(this.userKey(normalizeUserCode(session.userCode)))
      .exec();
    return true;
  }

  public async pollToken(deviceCode: string): Promise<ConsumeDeviceTokenResult> {
    if (!deviceCode || deviceCode.length > 256) return { status: 'expired_token' };
    const key = this.deviceKey(deviceCode);
    const raw = await this.redis.get(key);
    if (!raw) return { status: 'expired_token' };
    const session = JSON.parse(raw) as CliDeviceAuthSession;
    const now = Date.now();
    if (now >= session.expiresAt) {
      await this.redis.del(key);
      return { status: 'expired_token' };
    }
    if (session.status === 'denied') {
      await this.redis.del(key);
      return { status: 'access_denied' };
    }
    if (session.status === 'approved' && session.approvedPayload) {
      // Atomic single-use delete check: only the caller that deletes the key gets the payload.
      const deleted = await this.redis.del(key);
      if (deleted === 0) return { status: 'expired_token' };
      return { status: 'approved', payload: session.approvedPayload };
    }
    const ttlSeconds = Math.max(1, Math.ceil((session.expiresAt - now) / 1_000));
    let status: 'authorization_pending' | 'slow_down' = 'authorization_pending';
    let interval = session.intervalSeconds;
    if (session.lastPolledAt !== undefined && now - session.lastPolledAt < session.intervalSeconds * 1_000) {
      interval = Math.min(30, session.intervalSeconds + SLOW_DOWN_INCREMENT_SECONDS);
      status = 'slow_down';
    }
    await this.redis.set(key, JSON.stringify({ ...session, intervalSeconds: interval, lastPolledAt: now }), 'EX', ttlSeconds);
    return { status, interval };
  }

  public async close(): Promise<void> {
    await this.redis.quit().catch(() => {
      this.redis.disconnect();
    });
  }
}

export function createCliDeviceAuthStore(options: { redisUrl?: string } = {}): CliDeviceAuthStore {
  if (options.redisUrl) {
    return new RedisCliDeviceAuthStore(options.redisUrl);
  }
  return new MemoryCliDeviceAuthStore();
}
