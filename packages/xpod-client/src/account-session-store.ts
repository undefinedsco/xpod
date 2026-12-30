/**
 * Short-lived CSS account session cache for CLI account commands (pod create, credentials).
 *
 * Lives next to the shared Solid credentials ($SOLID_HOME/auth/account-session.json) and is
 * written with the same 0600 permission. It keeps, per server:
 * - the last account email (so prompts can prefill it), and
 * - an account token with an explicit expiry, so a sign-in can be reused for a short while.
 *
 * Passwords are never stored. An expired or rejected token simply falls back to a password prompt.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { getSolidAuthDir } from './credentials-store.js';

/** Default lifetime of a cached account session. */
export const ACCOUNT_SESSION_TTL_MS = 30 * 60 * 1000;

export interface StoredAccountSession {
  /** Remembered account email for this server, if any. */
  email?: string;
  /** Account token, present only while it has not expired. */
  token?: string;
  /** ISO timestamp after which the token is no longer used. */
  expiresAt?: string;
}

interface AccountSessionFile {
  version: 1;
  servers: Record<string, { email?: string; token?: string; expiresAt?: string }>;
}

export interface AccountSessionStore {
  load(baseUrl: string): StoredAccountSession;
  save(baseUrl: string, session: { email: string; token?: string; ttlMs?: number }): void;
  /** Drop the token for one server (keeping the remembered email), or everything when omitted. */
  clear(baseUrl?: string): void;
}

export function getAccountSessionPath(): string {
  return join(getSolidAuthDir(), 'account-session.json');
}

function serverKey(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

function readFile(): AccountSessionFile {
  try {
    const data = JSON.parse(readFileSync(getAccountSessionPath(), 'utf-8')) as Partial<AccountSessionFile>;
    if (data && data.version === 1 && data.servers && typeof data.servers === 'object') {
      return { version: 1, servers: data.servers };
    }
  } catch {
    // Missing or unreadable cache is the same as an empty one.
  }
  return { version: 1, servers: {} };
}

function writeFile(data: AccountSessionFile): void {
  mkdirSync(getSolidAuthDir(), { recursive: true });
  const filePath = getAccountSessionPath();
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600 });
  chmodSync(filePath, 0o600);
}

export function createAccountSessionStore(now: () => number = Date.now): AccountSessionStore {
  return {
    load(baseUrl) {
      const entry = readFile().servers[serverKey(baseUrl)];
      if (!entry) return {};
      const email = typeof entry.email === 'string' && entry.email ? entry.email : undefined;
      const expiresAtMs = typeof entry.expiresAt === 'string' ? Date.parse(entry.expiresAt) : Number.NaN;
      const tokenValid = typeof entry.token === 'string' && entry.token && Number.isFinite(expiresAtMs) && expiresAtMs > now();
      return {
        ...(email ? { email } : {}),
        ...(tokenValid ? { token: entry.token, expiresAt: entry.expiresAt } : {}),
      };
    },
    save(baseUrl, session) {
      const data = readFile();
      const entry: AccountSessionFile['servers'][string] = { email: session.email };
      if (session.token) {
        entry.token = session.token;
        entry.expiresAt = new Date(now() + (session.ttlMs ?? ACCOUNT_SESSION_TTL_MS)).toISOString();
      }
      data.servers[serverKey(baseUrl)] = entry;
      writeFile(data);
    },
    clear(baseUrl) {
      if (baseUrl === undefined) {
        const filePath = getAccountSessionPath();
        if (existsSync(filePath)) unlinkSync(filePath);
        return;
      }
      const data = readFile();
      const entry = data.servers[serverKey(baseUrl)];
      if (!entry) return;
      data.servers[serverKey(baseUrl)] = entry.email ? { email: entry.email } : {};
      writeFile(data);
    },
  };
}

/** Default store backed by $SOLID_HOME/auth/account-session.json. */
export const accountSessionStore: AccountSessionStore = createAccountSessionStore();
