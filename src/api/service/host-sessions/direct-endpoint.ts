import { randomBytes } from 'node:crypto';
import {
  DEFAULT_DIRECT_HTTP_TOKEN_TTL_MS,
  isAllowedDirectBaseUrl,
  signDirectHttpToken,
} from '@undefineds.co/xpod-client';

export const DIRECT_ENDPOINT_TTL_MS = 5 * 60_000;
export const DIRECT_ENDPOINT_MAX_DEVICES = 1_024;
const MAX_DIRECT_SECRET_LENGTH = 512;

interface DirectEndpointRecord {
  deviceId: string;
  ownerWebId?: string;
  directBaseUrl: string;
  directSecret: string;
  expiresAtMs: number;
}

export interface DirectEndpointStoreOptions {
  ttlMs?: number;
  tokenTtlMs?: number;
  maxDevices?: number;
  now?: () => number;
}

function httpError(statusCode: number, message: string, code: string): Error & { statusCode: number; code: string } {
  return Object.assign(new Error(message), { statusCode, code });
}

/**
 * Bounded in-memory registry of active host direct HTTP (`frp` / tunnel) RPC
 * endpoints. Strictly zero Pod RDF writes; secrets never leave this store or
 * enter logs/responses.
 */
export class InMemoryDirectEndpointStore {
  public readonly ttlMs: number;
  public readonly tokenTtlMs: number;
  public readonly maxDevices: number;
  private readonly now: () => number;
  private readonly endpoints = new Map<string, DirectEndpointRecord>();

  constructor(options: DirectEndpointStoreOptions = {}) {
    this.ttlMs = Math.max(1_000, Math.floor(options.ttlMs ?? DIRECT_ENDPOINT_TTL_MS));
    this.tokenTtlMs = Math.max(1_000, Math.floor(options.tokenTtlMs ?? DEFAULT_DIRECT_HTTP_TOKEN_TTL_MS));
    this.maxDevices = Math.max(1, Math.floor(options.maxDevices ?? DIRECT_ENDPOINT_MAX_DEVICES));
    this.now = options.now ?? (() => Date.now());
  }

  public register(input: {
    deviceId: string;
    ownerWebId?: string;
    directBaseUrl: string | null;
    directSecret?: string;
  }): { deviceId: string; registered: boolean; directBaseUrl?: string; expiresAt?: string } {
    this.pruneExpired();
    const deviceId = input.deviceId.trim();
    if (!deviceId || deviceId.length > 128) {
      throw httpError(400, 'deviceId must be a non-empty string up to 128 characters', 'invalid_device_id');
    }

    if (input.directBaseUrl === null) {
      const existing = this.endpoints.get(deviceId);
      if (existing && input.ownerWebId !== undefined && existing.ownerWebId && existing.ownerWebId !== input.ownerWebId) {
        throw httpError(403, 'Device endpoint belongs to a different owner', 'owner_mismatch');
      }
      this.endpoints.delete(deviceId);
      return { deviceId, registered: false };
    }

    const normalizedUrl = isAllowedDirectBaseUrl(input.directBaseUrl);
    if (!normalizedUrl) {
      throw httpError(400, 'directBaseUrl must be https: or http://127.0.0.1 / http://localhost', 'invalid_direct_url');
    }
    const existing = this.endpoints.get(deviceId);
    if (existing && input.ownerWebId !== undefined && existing.ownerWebId && existing.ownerWebId !== input.ownerWebId) {
      throw httpError(403, 'Device endpoint belongs to a different owner', 'owner_mismatch');
    }

    const secret = input.directSecret?.trim() || existing?.directSecret || '';
    if (!secret || secret.length < 16 || secret.length > MAX_DIRECT_SECRET_LENGTH) {
      throw httpError(400, 'directSecret must be between 16 and 512 characters', 'invalid_direct_secret');
    }

    if (!existing && this.endpoints.size >= this.maxDevices) {
      const oldestKey = this.endpoints.keys().next().value;
      if (oldestKey !== undefined) this.endpoints.delete(oldestKey);
    }

    const expiresAtMs = this.now() + this.ttlMs;
    this.endpoints.set(deviceId, {
      deviceId,
      ownerWebId: input.ownerWebId ?? existing?.ownerWebId,
      directBaseUrl: normalizedUrl,
      directSecret: secret,
      expiresAtMs,
    });
    return {
      deviceId,
      registered: true,
      directBaseUrl: normalizedUrl,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  /** Returns only the public base URL (never `directSecret`) when active and authorized. */
  public getPublicBaseUrl(deviceId: string, ownerWebId?: string): string | undefined {
    this.pruneExpired();
    const record = this.endpoints.get(deviceId.trim());
    if (!record) return undefined;
    if (ownerWebId !== undefined && record.ownerWebId && record.ownerWebId !== ownerWebId) {
      return undefined;
    }
    return record.directBaseUrl;
  }

  /** Returns true only when an active endpoint is explicitly bound to `ownerWebId`. */
  public isOwnedBy(deviceId: string, ownerWebId: string): boolean {
    this.pruneExpired();
    const record = this.endpoints.get(deviceId.trim());
    return Boolean(record && record.ownerWebId === ownerWebId);
  }

  /** Mints a short-lived HMAC-SHA256 bearer token for the authorized owner. */
  public mintToken(input: { ownerWebId: string; deviceId: string }): {
    directBaseUrl: string;
    token: string;
    expiresAt: string;
  } | undefined {
    this.pruneExpired();
    const record = this.endpoints.get(input.deviceId.trim());
    if (!record) return undefined;
    if (record.ownerWebId && record.ownerWebId !== input.ownerWebId) {
      return undefined;
    }
    const exp = this.now() + this.tokenTtlMs;
    const token = signDirectHttpToken(record.directSecret, {
      sub: input.ownerWebId,
      dev: record.deviceId,
      exp,
      jti: randomBytes(12).toString('hex'),
    });
    return {
      directBaseUrl: record.directBaseUrl,
      token,
      expiresAt: new Date(exp).toISOString(),
    };
  }

  public dispose(): void {
    this.endpoints.clear();
  }

  private pruneExpired(): void {
    const nowMs = this.now();
    for (const [deviceId, record] of [...this.endpoints.entries()]) {
      if (record.expiresAtMs <= nowMs) {
        this.endpoints.delete(deviceId);
      }
    }
  }
}
