import { expect, test } from 'bun:test';
import {
  HostHarnessScannerRegistry,
  runHostSessionSyncLoop,
  type HostHarnessSessionScanner,
  type HostHarnessSessionSummary,
  type HostSessionSyncCycleResult,
} from '@undefineds.co/xpod-client';

function makeSession(overrides: Partial<HostHarnessSessionSummary> = {}): HostHarnessSessionSummary {
  return {
    harnessId: 'codex',
    harnessName: 'Codex',
    nativeSessionId: 'cx-sync-1',
    title: 'Initial title',
    sourcePath: '/tmp/rollout-cx-sync-1.jsonl',
    status: 'completed',
    resumable: true,
    createdAt: '2026-12-26T01:00:00.000Z',
    updatedAt: '2026-12-26T01:05:00.000Z',
    messageCount: 2,
    messages: [
      { key: 'm1', role: 'user', content: 'hi', createdAt: '2026-12-26T01:00:00.000Z' },
      { key: 'm2', role: 'assistant', content: 'hello', createdAt: '2026-12-26T01:05:00.000Z' },
    ],
    ...overrides,
  };
}

test('runHostSessionSyncLoop skips HTTP POST when session fingerprints are unchanged', async () => {
  let scanCount = 0;
  let currentSessions: HostHarnessSessionSummary[] = [makeSession()];
  const scanner: HostHarnessSessionScanner = {
    id: 'codex',
    displayName: 'Codex',
    resumable: true,
    scan: async () => {
      scanCount += 1;
      if (scanCount === 3) {
        currentSessions = [
          makeSession({
            updatedAt: '2026-12-26T01:10:00.000Z',
            messageCount: 3,
          }),
        ];
      }
      return currentSessions;
    },
  };

  const registry = new HostHarnessScannerRegistry().register(scanner);
  const postedBatches: Array<{ auth: string | null; body: any }> = [];
  const cycles: HostSessionSyncCycleResult[] = [];

  const stats = await runHostSessionSyncLoop({
    gatewayUrl: 'https://cloud.example.test',
    deviceId: 'dev-loop-1',
    auth: { type: 'node', nodeToken: 'node-secret' },
    registry,
    intervalMs: 1,
    maxCycles: 4,
    sleepImpl: async () => undefined,
    fetchImpl: (async (_url, init) => {
      const headers = new Headers(init?.headers);
      postedBatches.push({
        auth: headers.get('authorization'),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return new Response(JSON.stringify({ syncedCount: 1 }), { status: 200 });
    }) as typeof fetch,
    onCycle: (cycle) => cycles.push(cycle),
  });

  // Cycle 1: uploads initial session
  // Cycle 2: unchanged -> 0 HTTP requests
  // Cycle 3: updatedAt/messageCount changed -> uploads updated session
  // Cycle 4: unchanged -> 0 HTTP requests
  expect(stats.cycles).toBe(4);
  expect(stats.httpCalls).toBe(2);
  expect(stats.uploaded).toBe(2);
  expect(stats.skippedUnchanged).toBe(2);
  expect(stats.errors).toBe(0);
  expect(postedBatches).toHaveLength(2);
  expect(postedBatches[0]!.auth).toBe('XpodNode dev-loop-1:node-secret');
  expect(postedBatches[0]!.body.deviceId).toBe('dev-loop-1');
  expect(postedBatches[1]!.body.sessions[0].messageCount).toBe(3);
  expect(cycles.map((c) => c.httpCalled)).toEqual([true, false, true, false]);
});

test('runHostSessionSyncLoop handles 404 gracefully and stops cleanly on abort', async () => {
  const controller = new AbortController();
  const registry = new HostHarnessScannerRegistry().register({
    id: 'codex',
    displayName: 'Codex',
    resumable: true,
    scan: async () => [makeSession()],
  });
  const logs: string[] = [];

  const stats = await runHostSessionSyncLoop({
    gatewayUrl: 'https://cloud.example.test',
    deviceId: 'dev-loop-404',
    auth: { type: 'node', nodeToken: 'node-secret' },
    registry,
    intervalMs: 1,
    signal: controller.signal,
    sleepImpl: async () => { controller.abort(); },
    fetchImpl: (async () => new Response('Not found', { status: 404 })) as typeof fetch,
    onLog: (msg) => logs.push(msg),
  });

  expect(stats.unsupported404).toBe(true);
  expect(stats.httpCalls).toBe(1);
  expect(stats.uploaded).toBe(0);
  expect(logs.some((l) => l.includes('404'))).toBe(true);
});
