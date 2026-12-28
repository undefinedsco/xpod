import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HostHarnessScannerRegistry,
  type HostHarnessSessionSummary,
} from '@undefineds.co/xpod-client';
import {
  createCliSessionAuthHeaders,
  createThrottledWarnLogger,
  sanitizeHostSessionErrorMessage,
  startHostSessionBridge,
} from '../../src/runtime/host-session-bridge';

function makeSession(overrides: Partial<HostHarnessSessionSummary> = {}): HostHarnessSessionSummary {
  return {
    harnessId: 'codex',
    harnessName: 'Codex',
    nativeSessionId: 'bridge-cx-1',
    title: 'SECRET-BRIDGE-TITLE',
    sourcePath: '/tmp/bridge-cx-1.jsonl',
    status: 'completed',
    resumable: true,
    createdAt: '2026-12-28T01:00:00.000Z',
    updatedAt: '2026-12-28T01:05:00.000Z',
    messageCount: 1,
    messages: [{ key: 'm1', role: 'user', content: 'SECRET-BRIDGE-BODY', createdAt: '2026-12-28T01:00:00.000Z' }],
    ...overrides,
  };
}

function makeRegistry(sessions: HostHarnessSessionSummary[] = [makeSession()]): HostHarnessScannerRegistry {
  return new HostHarnessScannerRegistry().register({
    id: 'codex',
    displayName: 'Codex',
    resumable: true,
    scan: async () => sessions,
  });
}

function makeAbortingPollResponse(signal?: AbortSignal | null): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('aborted', 'AbortError'));
      return;
    }
    signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
  });
}

describe('host-session-bridge', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns a no-op handle when gatewayUrl, deviceId, or auth are missing', async () => {
    const empty = startHostSessionBridge({ gatewayUrl: '', deviceId: 'dev-1', auth: { type: 'node', nodeToken: 'tok' } });
    const noDevice = startHostSessionBridge({ gatewayUrl: 'https://cloud.example.test', deviceId: '  ', auth: { type: 'node', nodeToken: 'tok' } });
    const noAuth = startHostSessionBridge({ gatewayUrl: 'https://cloud.example.test', deviceId: 'dev-1' });
    await expect(empty.stop()).resolves.toBeUndefined();
    await expect(noDevice.stop()).resolves.toBeUndefined();
    await expect(noAuth.stop()).resolves.toBeUndefined();
  });

  it('starts both continue worker and sync loop by default, logs count-only info, and stops cleanly', async () => {
    const info = vi.fn();
    const warn = vi.fn();
    const debug = vi.fn();
    const urls: string[] = [];
    let pollAborted = false;

    const bridge = startHostSessionBridge({
      gatewayUrl: 'https://cloud.example.test',
      deviceId: 'dev-bridge-1',
      auth: { type: 'node', nodeToken: 'node-secret' },
      hostSessionRegistry: makeRegistry(),
      hostSessionSyncIntervalMs: 60_000,
      logPrefix: 'Bridge test',
      logger: { info, warn, debug },
      fetchImpl: (async (input, init) => {
        const url = String(input);
        urls.push(url);
        if (url.includes('/api/host-sessions/sync')) {
          return new Response(JSON.stringify({ syncedCount: 1 }), { status: 200 });
        }
        if (url.includes('/api/host-sessions/device/jobs/next')) {
          init?.signal?.addEventListener('abort', () => { pollAborted = true; }, { once: true });
          return makeAbortingPollResponse(init?.signal);
        }
        return new Response('unexpected', { status: 500 });
      }) as typeof fetch,
    });

    await vi.waitFor(() => {
      expect(urls.some((u) => u === 'https://cloud.example.test/api/host-sessions/sync')).toBe(true);
      expect(urls.some((u) => u.startsWith('https://cloud.example.test/api/host-sessions/device/jobs/next'))).toBe(true);
      expect(info).toHaveBeenCalledTimes(1);
    }, { timeout: 5_000 });

    const message = String(info.mock.calls[0]?.[0] ?? '');
    expect(message).toContain('Bridge test host session sync complete');
    expect(message).toContain('scanned=1, uploaded=1, skipped=0');
    expect(message).not.toContain('SECRET-BRIDGE-TITLE');
    expect(message).not.toContain('SECRET-BRIDGE-BODY');
    expect(warn).not.toHaveBeenCalled();

    await bridge.stop();
    // Idempotent second stop
    await bridge.stop();
    expect(pollAborted).toBe(true);
  });

  it('skips sync loop when syncHostSessions is false while still running continue worker', async () => {
    const urls: string[] = [];
    const bridge = startHostSessionBridge({
      gatewayUrl: 'https://cloud.example.test',
      deviceId: 'dev-bridge-nosync',
      auth: { type: 'node', nodeToken: 'node-secret' },
      syncHostSessions: false,
      hostSessionRegistry: makeRegistry(),
      fetchImpl: (async (input, init) => {
        const url = String(input);
        urls.push(url);
        if (url.includes('/api/host-sessions/device/jobs/next')) {
          return makeAbortingPollResponse(init?.signal);
        }
        return new Response('{}', { status: 200 });
      }) as typeof fetch,
    });

    await vi.waitFor(() => {
      expect(urls.some((u) => u.startsWith('https://cloud.example.test/api/host-sessions/device/jobs/next'))).toBe(true);
    }, { timeout: 5_000 });
    await bridge.stop();
    expect(urls.some((u) => u.includes('/api/host-sessions/sync'))).toBe(false);
  });

  it('exchanges and caches CLI bearer tokens and rejects missing or mismatched credentials', async () => {
    const controller = new AbortController();
    let tokenCalls = 0;
    const stored = {
      url: 'https://id.example.test/',
      webId: 'https://pod.example.test/alice/profile/card#me',
      podUrl: 'https://pod.example.test/alice/',
      authType: 'client_credentials' as const,
      secrets: {
        clientId: 'cid-1',
        clientSecret: 'csec-1',
      },
    };
    let currentCreds: typeof stored | null = stored;

    const getAuthHeaders = createCliSessionAuthHeaders({
      issuer: 'https://id.example.test/',
      expectedCredentialOrigin: 'https://id.example.test',
      fallbackPodIri: 'https://pod.example.test/alice/',
      signal: controller.signal,
      loadCredentialsImpl: () => currentCreds,
      fetchImpl: (async () => {
        tokenCalls += 1;
        return new Response(JSON.stringify({ access_token: 'tok-issued-1', expires_in: 300 }), { status: 200 });
      }) as typeof fetch,
    });

    const first = await getAuthHeaders();
    const second = await getAuthHeaders();
    expect(tokenCalls).toBe(1);
    expect(first).toEqual({
      Authorization: 'Bearer tok-issued-1',
      'X-Xpod-Pod-Url': 'https://pod.example.test/alice/',
    });
    expect(second).toEqual(first);

    currentCreds = { ...stored, url: 'https://other.example.test/' };
    await expect(getAuthHeaders()).rejects.toThrow('CLI credentials unavailable');

    currentCreds = null;
    await expect(getAuthHeaders()).rejects.toThrow('CLI credentials unavailable');
    controller.abort();
  });

  it('redacts secrets and throttles repeated warnings until reset', () => {
    const warn = vi.fn();
    const debug = vi.fn();
    let nowMs = 1_000;
    const throttled = createThrottledWarnLogger({ warn, debug }, 60_000, () => nowMs);

    throttled.warn('sync', 'failed Bearer secret-tok XpodNode d:node-tok clientSecret=my-sec');
    throttled.warn('sync', 'failed Bearer secret-tok XpodNode d:node-tok clientSecret=my-sec');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(debug).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).not.toContain('secret-tok');
    expect(String(warn.mock.calls[0]?.[0])).not.toContain('node-tok');
    expect(String(warn.mock.calls[0]?.[0])).not.toContain('my-sec');

    nowMs += 60_001;
    throttled.warn('sync', 'failed Bearer secret-tok XpodNode d:node-tok clientSecret=my-sec');
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[1]?.[0])).toContain('(suppressed 1 repeated warnings)');

    throttled.reset('sync');
    throttled.warn('sync', 'failed Bearer secret-tok XpodNode d:node-tok clientSecret=my-sec');
    expect(warn).toHaveBeenCalledTimes(3);
    expect(sanitizeHostSessionErrorMessage('sk-proj-1234567890')).toBe('sk-[redacted]');
  });
});
