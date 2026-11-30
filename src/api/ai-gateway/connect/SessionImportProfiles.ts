import path from 'node:path';
import type { LocalSessionImportResult } from './FileSessionImportAdapter';

/**
 * Declarative description of one local session file location.
 *
 * The profile owns the path because each CLI has its own data-directory contract. The adapter
 * stays provider-agnostic: it resolves exactly one path and reads it. `env` exists so a profile can
 * honour an override the installed CLI itself defines; Xpod never adds an environment option of its
 * own, and an explicitly configured override is authoritative (no stale-account fallback).
 */
export interface SessionImportProfile {
  id: string;
  provider: string;
  offeringId: string;
  resolvePath(homeDir: string, env: NodeJS.ProcessEnv): string;
  importSession(payload: Record<string, unknown>): LocalSessionImportResult;
}

export const KIMI_CODE_SESSION_IMPORT_PROFILE: SessionImportProfile = {
  id: 'kimi-code-credentials-json',
  provider: 'kimi',
  offeringId: 'subscription-key',
  // The installed Kimi CLI resolves its data directory as KIMI_CODE_HOME ?? ~/.kimi-code and keeps
  // credentials at <dataDir>/credentials/<name>.json. A configured KIMI_CODE_HOME is authoritative:
  // it must not fall back to the default directory or to another subscriber's account.
  resolvePath: (homeDir, env) => path.join(
    stringValue(env?.KIMI_CODE_HOME) ?? path.join(homeDir, '.kimi-code'),
    'credentials',
    'kimi-code.json',
  ),
  importSession: importKimiCodeSession,
};

function importKimiCodeSession(payload: Record<string, unknown>): LocalSessionImportResult {
  const accessToken = stringValue(payload.access_token);
  const refreshToken = stringValue(payload.refresh_token);
  const expiresAt = unixSecondsIsoValue(payload.expires_at);
  const scope = stringValue(payload.scope);
  const tokenType = stringValue(payload.token_type);
  const expiresIn = numberValue(payload.expires_in);
  if (!accessToken || !refreshToken) {
    throw new Error('local_session_missing_tokens');
  }
  return {
    secret: withoutUndefined({
      type: 'deviceCodeOAuth',
      accessToken,
      refreshToken,
      expiresAt,
      scope,
      tokenType,
      expiresIn,
    }),
    credentialAuthMode: 'deviceCodeOAuth',
    accountLabel: 'Kimi Subscription',
    metadata: {
      source: 'local-kimi-code-credentials-json',
    },
  };
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function unixSecondsIsoValue(value: unknown): string | undefined {
  const seconds = numberValue(value);
  if (seconds === undefined || seconds <= 0) {
    return undefined;
  }
  const milliseconds = seconds * 1000;
  if (!Number.isFinite(milliseconds)) {
    return undefined;
  }
  const date = new Date(milliseconds);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function withoutUndefined(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}
