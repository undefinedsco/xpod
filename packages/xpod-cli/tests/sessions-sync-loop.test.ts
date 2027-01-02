import { expect, test } from 'bun:test';
import {
  DEFAULT_HOST_SESSION_SYNC_BATCH_SIZE,
  HostHarnessContinuationRegistry,
  HostHarnessScannerRegistry,
  MAX_HOST_SESSION_SYNC_BATCH_SIZE,
  createHostSessionWatchTrigger,
  normalizeHostSessionSyncBatchSize,
  runHostSessionSyncLoop,
  type HostHarnessScanOptions,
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
    continuationRegistry: new HostHarnessContinuationRegistry(),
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
    continuationRegistry: new HostHarnessContinuationRegistry(),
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

test('runHostSessionSyncLoop chunks changed sessions and commits fingerprints per chunk on partial failure', async () => {
  expect(DEFAULT_HOST_SESSION_SYNC_BATCH_SIZE).toBe(5);
  expect(normalizeHostSessionSyncBatchSize(0)).toBe(1);
  expect(normalizeHostSessionSyncBatchSize(99)).toBe(MAX_HOST_SESSION_SYNC_BATCH_SIZE);
  expect(normalizeHostSessionSyncBatchSize(undefined)).toBe(DEFAULT_HOST_SESSION_SYNC_BATCH_SIZE);

  const sessions = Array.from({ length: 12 }, (_, idx) => makeSession({
    nativeSessionId: `cx-chunk-${idx + 1}`,
    updatedAt: new Date(Date.parse('2026-12-26T01:00:00.000Z') + idx * 1000).toISOString(),
  }));
  const registry = new HostHarnessScannerRegistry().register({
    id: 'codex',
    displayName: 'Codex',
    resumable: true,
    scan: async () => sessions,
  });

  const fingerprints = new Map<string, string>();
  const batchSizes: number[] = [];
  const cycles: HostSessionSyncCycleResult[] = [];
  let callIndex = 0;

  // Cycle 1: chunks [5, 5, 2]; chunk #3 returns HTTP 504 -> first 10 stay committed!
  // Cycle 2: retries only the remaining 2 sessions and succeeds.
  // Cycle 3: all 12 unchanged -> 0 HTTP requests.
  const stats = await runHostSessionSyncLoop({
    gatewayUrl: 'https://cloud.example.test',
    deviceId: 'dev-loop-chunk',
    auth: { type: 'node', nodeToken: 'node-secret' },
    registry,
    continuationRegistry: new HostHarnessContinuationRegistry(),
    fingerprints,
    intervalMs: 1,
    maxCycles: 3,
    sleepImpl: async () => undefined,
    fetchImpl: (async (_url, init) => {
      callIndex += 1;
      const body = JSON.parse(String(init?.body));
      batchSizes.push(body.sessions.length);
      if (callIndex === 3) {
        return new Response('Gateway Timeout', { status: 504 });
      }
      return new Response(JSON.stringify({ syncedCount: body.sessions.length }), { status: 200 });
    }) as typeof fetch,
    onCycle: (cycle) => cycles.push(cycle),
  });

  expect(batchSizes).toEqual([5, 5, 2, 2]);
  expect(fingerprints.size).toBe(12);
  expect(stats.cycles).toBe(3);
  expect(stats.httpCalls).toBe(4);
  expect(stats.uploaded).toBe(12);
  expect(stats.errors).toBe(1);
  expect(cycles[0]).toMatchObject({ scanned: 12, skippedUnchanged: 0, uploaded: 10, httpCalled: true, error: 'HTTP 504' });
  expect(cycles[1]).toMatchObject({ scanned: 12, skippedUnchanged: 10, uploaded: 2, httpCalled: true });
  expect(cycles[2]).toMatchObject({ scanned: 12, skippedUnchanged: 12, uploaded: 0, httpCalled: false });
});

test('runHostSessionSyncLoop preserves partial uploaded count when a later chunk throws', async () => {
  const sessions = Array.from({ length: 7 }, (_, idx) => makeSession({
    nativeSessionId: `cx-throw-${idx + 1}`,
    updatedAt: new Date(Date.parse('2026-12-26T02:00:00.000Z') + idx * 1000).toISOString(),
  }));
  const registry = new HostHarnessScannerRegistry().register({
    id: 'codex',
    displayName: 'Codex',
    resumable: true,
    scan: async () => sessions,
  });

  const fingerprints = new Map<string, string>();
  const cycles: HostSessionSyncCycleResult[] = [];
  let callIndex = 0;

  const stats = await runHostSessionSyncLoop({
    gatewayUrl: 'https://cloud.example.test',
    deviceId: 'dev-loop-throw',
    auth: { type: 'node', nodeToken: 'node-secret' },
    registry,
    continuationRegistry: new HostHarnessContinuationRegistry(),
    fingerprints,
    batchSize: 5,
    once: true,
    fetchImpl: (async (_url, init) => {
      callIndex += 1;
      if (callIndex === 2) {
        throw new Error('socket hang up Bearer secret-in-err');
      }
      const body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ syncedCount: body.sessions.length }), { status: 200 });
    }) as typeof fetch,
    onCycle: (cycle) => cycles.push(cycle),
  });

  expect(fingerprints.size).toBe(5);
  expect(stats.uploaded).toBe(5);
  expect(stats.httpCalls).toBe(2);
  expect(stats.errors).toBe(1);
  expect(cycles[0]?.scanned).toBe(7);
  expect(cycles[0]?.uploaded).toBe(5);
  expect(cycles[0]?.httpCalled).toBe(true);
  expect(cycles[0]?.error).toContain('Bearer [REDACTED]');
});

test('runHostSessionSyncLoop re-uploads when only session title changes', async () => {
  let scanCount = 0;
  const scanner: HostHarnessSessionScanner = {
    id: 'codex',
    displayName: 'Codex',
    resumable: true,
    scan: async () => {
      scanCount += 1;
      return [
        makeSession({
          title: scanCount === 1 ? 'Raw prompt fallback' : 'Native session title',
        }),
      ];
    },
  };

  const registry = new HostHarnessScannerRegistry().register(scanner);
  const postedTitles: string[] = [];
  const cycles: HostSessionSyncCycleResult[] = [];

  const stats = await runHostSessionSyncLoop({
    gatewayUrl: 'https://cloud.example.test',
    deviceId: 'dev-loop-title',
    auth: { type: 'node', nodeToken: 'node-secret' },
    registry,
    continuationRegistry: new HostHarnessContinuationRegistry(),
    intervalMs: 1,
    maxCycles: 3,
    sleepImpl: async () => undefined,
    fetchImpl: (async (_url, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      postedTitles.push(body?.sessions?.[0]?.title);
      return new Response(JSON.stringify({ syncedCount: 1 }), { status: 200 });
    }) as typeof fetch,
    onCycle: (cycle) => cycles.push(cycle),
  });

  // Cycle 1: initial title uploaded
  // Cycle 2: same updatedAt & messageCount, ONLY title changed -> re-uploaded
  // Cycle 3: unchanged -> skipped
  expect(stats.cycles).toBe(3);
  expect(stats.httpCalls).toBe(2);
  expect(stats.uploaded).toBe(2);
  expect(stats.skippedUnchanged).toBe(1);
  expect(postedTitles).toEqual(['Raw prompt fallback', 'Native session title']);
  expect(cycles.map((c) => c.httpCalled)).toEqual([true, true, false]);
});

test('runHostSessionSyncLoop defaults to metadata-only (withMessages: false) and watch trigger debounces/falls back safely', async () => {
  const seenOptions: HostHarnessScanOptions[] = [];
  const registry = new HostHarnessScannerRegistry().register({
    id: 'codex',
    displayName: 'Codex',
    resumable: true,
    scan: async (opts) => {
      seenOptions.push(opts);
      return [makeSession({ messages: opts.withMessages ? makeSession().messages : undefined })];
    },
  });

  await runHostSessionSyncLoop({
    gatewayUrl: 'https://cloud.example.test',
    deviceId: 'dev-loop-meta',
    auth: { type: 'node', nodeToken: 'node-secret' },
    registry,
    continuationRegistry: new HostHarnessContinuationRegistry(),
    once: true,
    fetchImpl: (async () => new Response(JSON.stringify({ syncedCount: 1 }), { status: 200 })) as typeof fetch,
  });
  expect(seenOptions[0]?.withMessages).toBe(false);

  // Debounced fs.watch trigger coalesces rapid events and falls back cleanly when watch throws
  let listener: (() => void) | undefined;
  let closed = false;
  const trigger = createHostSessionWatchTrigger({
    roots: ['/missing-throws', '/active-root'],
    debounceMs: 500,
    watchImpl: (dir, _opts, cb) => {
      if (dir === '/missing-throws') throw new Error('ENOENT');
      listener = cb;
      return { close: () => { closed = true; } };
    },
  });
  expect(listener).toBeDefined();
  const started = Date.now();
  const waiting = trigger.waitForNext(10_000);
  listener!();
  listener!();
  await waiting;
  expect(Date.now() - started).toBeGreaterThanOrEqual(450);
  expect(Date.now() - started < 5_000).toBe(true);
  trigger.close();
  expect(closed).toBe(true);
});

test('runHostSessionSyncLoop discovers and caches harness models and syncs them even with zero sessions', async () => {
  let discoverCalls = 0;
  let nowMs = Date.parse('2026-12-26T05:00:00.000Z');
  const scannerRegistry = new HostHarnessScannerRegistry().register({
    id: 'mock-harness',
    displayName: 'Mock Harness',
    resumable: true,
    scan: async () => [],
  });
  const continuationRegistry = new HostHarnessContinuationRegistry().register({
    harnessId: 'mock-harness',
    displayName: 'Mock Harness',
    supportsResume: true,
    supportsTakeover: true,
    supportsFork: false,
    supportsCreate: true,
    discoverModels: async () => {
      discoverCalls += 1;
      return [{ id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' }];
    },
    buildCommand: (input) => ({
      harnessId: 'mock-harness',
      strategy: 'native-resume',
      executable: 'mock',
      args: [input.prompt],
      prompt: input.prompt,
      usedHandoff: false,
    }),
    parseOutput: (stdout) => ({ replyText: stdout }),
  });

  const postedBodies: any[] = [];
  const stats = await runHostSessionSyncLoop({
    gatewayUrl: 'https://cloud.example.test',
    deviceId: 'dev-loop-models',
    auth: { type: 'node', nodeToken: 'node-secret' },
    registry: scannerRegistry,
    continuationRegistry,
    intervalMs: 1,
    maxCycles: 3,
    nowImpl: () => {
      nowMs += 1_000;
      return new Date(nowMs);
    },
    sleepImpl: async () => undefined,
    fetchImpl: (async (_url, init) => {
      postedBodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ syncedCount: 0 }), { status: 200 });
    }) as typeof fetch,
  });

  expect(discoverCalls).toBe(1);
  expect(stats.httpCalls).toBe(1);
  expect(postedBodies[0].sessions).toEqual([]);
  expect(postedBodies[0].harnesses).toEqual([
    {
      harnessId: 'mock-harness',
      harnessName: 'Mock Harness',
      supportsCreate: true,
      models: [{ id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' }],
    },
  ]);
});

test('runHostSessionSyncLoop periodically resyncs unchanged sessions once fullResyncIntervalMs elapses', async () => {
  let nowMs = Date.parse('2026-12-26T05:00:00.000Z');
  const scannerRegistry = new HostHarnessScannerRegistry().register({
    id: 'codex',
    displayName: 'Codex',
    resumable: true,
    scan: async () => [makeSession({ nativeSessionId: 'cx-periodic-1' })],
  });

  const cycles: HostSessionSyncCycleResult[] = [];
  const timestamps = [
    nowMs,
    nowMs + 5 * 60_000,
    nowMs + 10 * 60_000,
    nowMs + 15 * 60_000,
  ];
  let tick = 0;

  const stats = await runHostSessionSyncLoop({
    gatewayUrl: 'https://cloud.example.test',
    deviceId: 'dev-loop-periodic',
    auth: { type: 'node', nodeToken: 'node-secret' },
    registry: scannerRegistry,
    continuationRegistry: new HostHarnessContinuationRegistry(),
    intervalMs: 1,
    fullResyncIntervalMs: 10 * 60_000,
    maxCycles: 4,
    nowImpl: () => {
      const value = timestamps[Math.min(tick, timestamps.length - 1)]!;
      return new Date(value);
    },
    sleepImpl: async () => {
      tick += 1;
    },
    fetchImpl: (async () => new Response(JSON.stringify({ syncedCount: 1, catalogEpoch: 'ep-1' }), { status: 200 })) as typeof fetch,
    onCycle: (cycle) => cycles.push(cycle),
  });

  expect(stats.cycles).toBe(4);
  expect(stats.httpCalls).toBe(2);
  expect(stats.uploaded).toBe(2);
  expect(stats.skippedUnchanged).toBe(2);
  expect(cycles.map((c) => c.httpCalled)).toEqual([true, false, true, false]);
  expect(cycles[1]).toMatchObject({ scanned: 1, skippedUnchanged: 1, uploaded: 0, httpCalled: false });
  expect(cycles[2]).toMatchObject({ scanned: 1, skippedUnchanged: 0, uploaded: 1, httpCalled: true });
  expect(cycles[3]).toMatchObject({ scanned: 1, skippedUnchanged: 1, uploaded: 0, httpCalled: false });
});

test('runHostSessionSyncLoop triggers immediate full resync when catalogEpoch changes without infinite looping', async () => {
  let scanCount = 0;
  const s1 = makeSession({ nativeSessionId: 'cx-epoch-1', updatedAt: '2026-12-26T01:00:00.000Z' });
  const s2 = makeSession({ nativeSessionId: 'cx-epoch-2', updatedAt: '2026-12-26T01:01:00.000Z' });
  const scannerRegistry = new HostHarnessScannerRegistry().register({
    id: 'codex',
    displayName: 'Codex',
    resumable: true,
    scan: async () => {
      scanCount += 1;
      if (scanCount >= 2) {
        return [
          { ...s1, updatedAt: '2026-12-26T01:05:00.000Z', messageCount: 3 },
          s2,
        ];
      }
      return [s1, s2];
    },
  });

  let discoverCalls = 0;
  const continuationRegistry = new HostHarnessContinuationRegistry().register({
    harnessId: 'codex',
    displayName: 'Codex',
    supportsResume: true,
    supportsTakeover: true,
    supportsFork: true,
    supportsCreate: true,
    discoverModels: async () => {
      discoverCalls += 1;
      return [{ id: 'gpt-5', name: 'GPT-5' }];
    },
    buildCommand: (input) => ({
      harnessId: 'codex',
      strategy: 'native-resume',
      executable: 'codex',
      args: [input.prompt],
      prompt: input.prompt,
      usedHandoff: false,
    }),
    parseOutput: (stdout) => ({ replyText: stdout }),
  });

  let sleepCalls = 0;
  const postedBatches: Array<{ sessions: string[]; hasHarnesses: boolean }> = [];
  const cycles: HostSessionSyncCycleResult[] = [];
  let httpCall = 0;

  // Cycle 1: uploads [cx-epoch-1, cx-epoch-2] -> server returns epoch-A
  // Cycle 2: only cx-epoch-1 changed -> uploads [cx-epoch-1] -> server returns epoch-B (restarted!)
  //          worker immediately runs Cycle 3 WITHOUT sleeping
  // Cycle 3: uploads previously skipped [cx-epoch-2] -> server returns epoch-B (no loop!)
  // Cycle 4: both unchanged -> 0 HTTP requests
  const stats = await runHostSessionSyncLoop({
    gatewayUrl: 'https://cloud.example.test',
    deviceId: 'dev-loop-epoch',
    auth: { type: 'node', nodeToken: 'node-secret' },
    registry: scannerRegistry,
    continuationRegistry,
    intervalMs: 1,
    fullResyncIntervalMs: 10 * 60_000,
    maxCycles: 4,
    sleepImpl: async () => {
      sleepCalls += 1;
    },
    fetchImpl: (async (_url, init) => {
      httpCall += 1;
      const body = JSON.parse(String(init?.body));
      postedBatches.push({
        sessions: body.sessions.map((s: any) => s.nativeSessionId),
        hasHarnesses: Array.isArray(body.harnesses) && body.harnesses.length > 0,
      });
      const epoch = httpCall === 1 ? 'epoch-A' : 'epoch-B';
      return new Response(JSON.stringify({ syncedCount: body.sessions.length, catalogEpoch: epoch }), { status: 200 });
    }) as typeof fetch,
    onCycle: (cycle) => cycles.push(cycle),
  });

  expect(discoverCalls).toBe(1);
  expect(stats.cycles).toBe(4);
  expect(stats.httpCalls).toBe(3);
  expect(stats.uploaded).toBe(4);
  expect(stats.skippedUnchanged).toBe(4);
  expect(postedBatches).toEqual([
    { sessions: ['cx-epoch-2', 'cx-epoch-1'], hasHarnesses: true },
    { sessions: ['cx-epoch-1'], hasHarnesses: true },
    { sessions: ['cx-epoch-2'], hasHarnesses: true },
  ]);
  expect(cycles.map((c) => c.httpCalled)).toEqual([true, true, true, false]);
  // Sleep happened after cycle 1 and cycle 3, NOT between cycle 2 (epoch change) and cycle 3 (immediate resync).
  expect(sleepCalls).toBe(2);
});

test('runHostSessionSyncLoop sends pruneMissing and keepSessions on final chunk of non-truncated full resyncs', async () => {
  const baseMs = Date.parse('2026-12-30T05:00:00.000Z');
  const s1 = makeSession({ nativeSessionId: 'cx-prune-1', updatedAt: new Date(baseMs).toISOString() });
  const s2 = makeSession({ nativeSessionId: 'cx-prune-2', updatedAt: new Date(baseMs + 1_000).toISOString() });

  // Case 1: Cycle 1 full resync -> pruneMissing: true + normalized scannedHarnesses + keepSessions
  //         Cycle 2 incremental delta -> NO pruneMissing / keepSessions
  //         Cycle 3 periodic full resync -> pruneMissing: true + keepSessions
  //         Cycle 4 periodic full resync with 0 sessions -> empty POST with pruneMissing: true
  const timestamps = [
    baseMs,
    baseMs + 60_000,
    baseMs + 10 * 60_000,
    baseMs + 20 * 60_000,
  ];
  let cycleIdx = 0;
  const posted: any[] = [];
  const registry = new HostHarnessScannerRegistry()
    .register({
      id: 'Codex',
      displayName: 'Codex',
      resumable: true,
      scan: async () => {
        if (cycleIdx === 0) return [s1, s2];
        if (cycleIdx === 1) return [{ ...s1, messageCount: 3, updatedAt: new Date(baseMs + 2_000).toISOString() }, s2];
        if (cycleIdx === 2) return [s2];
        return [];
      },
    })
    .register({
      id: 'claude-code',
      displayName: 'Claude Code',
      resumable: true,
      scan: async () => [],
    });

  await runHostSessionSyncLoop({
    gatewayUrl: 'https://cloud.example.test',
    deviceId: 'dev-loop-prune',
    auth: { type: 'node', nodeToken: 'node-secret' },
    registry,
    continuationRegistry: new HostHarnessContinuationRegistry(),
    limit: 50,
    batchSize: 5,
    intervalMs: 1,
    fullResyncIntervalMs: 10 * 60_000,
    maxCycles: 4,
    nowImpl: () => new Date(timestamps[Math.min(cycleIdx, timestamps.length - 1)]!),
    sleepImpl: async () => { cycleIdx += 1; },
    fetchImpl: (async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      posted.push(body);
      return new Response(JSON.stringify({ syncedCount: body.sessions.length, pruned: 0 }), { status: 200 });
    }) as typeof fetch,
  });

  expect(posted).toHaveLength(4);
  expect(posted[0].pruneMissing).toBe(true);
  expect(posted[0].scannedHarnesses).toEqual(['codex', 'claude-code']);
  expect(posted[0].keepSessions).toEqual([
    { harnessId: 'codex', nativeSessionId: 'cx-prune-2' },
    { harnessId: 'codex', nativeSessionId: 'cx-prune-1' },
  ]);
  expect(posted[1].pruneMissing).toBeUndefined();
  expect(posted[1].scannedHarnesses).toBeUndefined();
  expect(posted[1].keepSessions).toBeUndefined();
  expect(posted[2].pruneMissing).toBe(true);
  expect(posted[2].scannedHarnesses).toEqual(['codex', 'claude-code']);
  expect(posted[2].keepSessions).toEqual([{ harnessId: 'codex', nativeSessionId: 'cx-prune-2' }]);
  expect(posted[2].sessions.map((s: any) => s.nativeSessionId)).toEqual(['cx-prune-2']);
  expect(posted[3].pruneMissing).toBe(true);
  expect(posted[3].scannedHarnesses).toEqual(['codex', 'claude-code']);
  expect(posted[3].keepSessions).toBeUndefined();
  expect(posted[3].sessions).toEqual([]);

  // Case 2: harnessIds filter scopes scannedHarnesses and keepSessions
  const filteredPosts: any[] = [];
  await runHostSessionSyncLoop({
    gatewayUrl: 'https://cloud.example.test',
    deviceId: 'dev-loop-prune-filter',
    auth: { type: 'node', nodeToken: 'node-secret' },
    registry: new HostHarnessScannerRegistry()
      .register({
        id: 'codex',
        displayName: 'Codex',
        resumable: true,
        scan: async () => [s1],
      })
      .register({
        id: 'claude-code',
        displayName: 'Claude Code',
        resumable: true,
        scan: async () => [makeSession({ harnessId: 'claude-code', nativeSessionId: 'cc-skip' })],
      }),
    continuationRegistry: new HostHarnessContinuationRegistry(),
    harnessIds: ['codex'],
    limit: 50,
    batchSize: 5,
    once: true,
    fetchImpl: (async (_url, init) => {
      filteredPosts.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ syncedCount: 1, pruned: 0 }), { status: 200 });
    }) as typeof fetch,
  });
  expect(filteredPosts).toHaveLength(1);
  expect(filteredPosts[0].pruneMissing).toBe(true);
  expect(filteredPosts[0].scannedHarnesses).toEqual(['codex']);
  expect(filteredPosts[0].keepSessions).toEqual([{ harnessId: 'codex', nativeSessionId: 'cx-prune-1' }]);

  // Case 3: Truncated scan (scanned.length >= limit) NEVER sends pruneMissing
  const truncatedPosts: any[] = [];
  await runHostSessionSyncLoop({
    gatewayUrl: 'https://cloud.example.test',
    deviceId: 'dev-loop-prune-trunc',
    auth: { type: 'node', nodeToken: 'node-secret' },
    registry: new HostHarnessScannerRegistry().register({
      id: 'codex',
      displayName: 'Codex',
      resumable: true,
      scan: async () => [s1, s2],
    }),
    continuationRegistry: new HostHarnessContinuationRegistry(),
    limit: 2,
    batchSize: 5,
    once: true,
    fetchImpl: (async (_url, init) => {
      truncatedPosts.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ syncedCount: 2, pruned: 0 }), { status: 200 });
    }) as typeof fetch,
  });
  expect(truncatedPosts).toHaveLength(1);
  expect(truncatedPosts[0].pruneMissing).toBeUndefined();
  expect(truncatedPosts[0].keepSessions).toBeUndefined();

  // Case 4: Multi-batch non-truncated full resync (12 sessions, batchSize=5, limit=50 -> 3 chunks)
  // sends pruneMissing + full 12-item keepSessions ONLY on chunk 3 when chunks 1 & 2 succeed.
  const multiBatchSessions = Array.from({ length: 12 }, (_, i) => makeSession({
    nativeSessionId: `cx-mb-${i}`,
    updatedAt: new Date(baseMs + i * 1_000).toISOString(),
  }));
  const multiPosts: any[] = [];
  await runHostSessionSyncLoop({
    gatewayUrl: 'https://cloud.example.test',
    deviceId: 'dev-loop-prune-mb',
    auth: { type: 'node', nodeToken: 'node-secret' },
    registry: new HostHarnessScannerRegistry().register({
      id: 'codex',
      displayName: 'Codex',
      resumable: true,
      scan: async () => multiBatchSessions,
    }),
    continuationRegistry: new HostHarnessContinuationRegistry(),
    limit: 50,
    batchSize: 5,
    once: true,
    fetchImpl: (async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      multiPosts.push(body);
      return new Response(JSON.stringify({ syncedCount: body.sessions.length, pruned: 0 }), { status: 200 });
    }) as typeof fetch,
  });
  expect(multiPosts).toHaveLength(3);
  expect(multiPosts.map((p) => p.sessions.length)).toEqual([5, 5, 2]);
  expect(multiPosts[0].pruneMissing).toBeUndefined();
  expect(multiPosts[0].keepSessions).toBeUndefined();
  expect(multiPosts[1].pruneMissing).toBeUndefined();
  expect(multiPosts[1].keepSessions).toBeUndefined();
  expect(multiPosts[2].pruneMissing).toBe(true);
  expect(multiPosts[2].scannedHarnesses).toEqual(['codex']);
  expect(multiPosts[2].keepSessions).toHaveLength(12);
  expect(multiPosts[2].keepSessions.map((k: any) => k.nativeSessionId).sort()).toEqual(
    multiBatchSessions.map((s) => s.nativeSessionId).sort(),
  );

  // Case 5: Multi-batch full resync where an earlier chunk fails NEVER sends pruneMissing.
  const failingMultiPosts: any[] = [];
  let failingCall = 0;
  await runHostSessionSyncLoop({
    gatewayUrl: 'https://cloud.example.test',
    deviceId: 'dev-loop-prune-mb-fail',
    auth: { type: 'node', nodeToken: 'node-secret' },
    registry: new HostHarnessScannerRegistry().register({
      id: 'codex',
      displayName: 'Codex',
      resumable: true,
      scan: async () => multiBatchSessions,
    }),
    continuationRegistry: new HostHarnessContinuationRegistry(),
    limit: 50,
    batchSize: 5,
    once: true,
    fetchImpl: (async (_url, init) => {
      failingCall += 1;
      const body = JSON.parse(String(init?.body));
      failingMultiPosts.push(body);
      if (failingCall === 2) {
        return new Response('Gateway Timeout', { status: 504 });
      }
      return new Response(JSON.stringify({ syncedCount: body.sessions.length, pruned: 0 }), { status: 200 });
    }) as typeof fetch,
  });
  expect(failingMultiPosts).toHaveLength(2);
  expect(failingMultiPosts.every((p) => p.pruneMissing === undefined && p.keepSessions === undefined)).toBe(true);

  // Case 6: Per-harness truncation excludes truncated harness from scannedHarnesses
  // while keeping complete harnesses eligible and preserving all 22 in keepSessions.
  const perHarnessPosts: any[] = [];
  const codex20 = Array.from({ length: 20 }, (_, i) => makeSession({
    harnessId: 'codex',
    nativeSessionId: `cx-cap-${i}`,
    updatedAt: new Date(baseMs + i * 1_000).toISOString(),
  }));
  const claude2 = Array.from({ length: 2 }, (_, i) => makeSession({
    harnessId: 'claude-code',
    nativeSessionId: `cc-ok-${i}`,
    updatedAt: new Date(baseMs + i * 1_000).toISOString(),
  }));
  await runHostSessionSyncLoop({
    gatewayUrl: 'https://cloud.example.test',
    deviceId: 'dev-loop-prune-per-harness',
    auth: { type: 'node', nodeToken: 'node-secret' },
    registry: new HostHarnessScannerRegistry()
      .register({ id: 'codex', displayName: 'Codex', resumable: true, scan: async () => codex20 })
      .register({ id: 'claude-code', displayName: 'Claude Code', resumable: true, scan: async () => claude2 }),
    continuationRegistry: new HostHarnessContinuationRegistry(),
    limit: 50,
    batchSize: 20,
    once: true,
    fetchImpl: (async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      perHarnessPosts.push(body);
      return new Response(JSON.stringify({ syncedCount: body.sessions.length, pruned: 0 }), { status: 200 });
    }) as typeof fetch,
  });
  expect(perHarnessPosts).toHaveLength(2);
  expect(perHarnessPosts[0].pruneMissing).toBeUndefined();
  expect(perHarnessPosts[1].pruneMissing).toBe(true);
  expect(perHarnessPosts[1].scannedHarnesses).toEqual(['claude-code']);
  expect(perHarnessPosts[1].keepSessions).toHaveLength(22);

  // Case 7: Scanner error excludes failing harness from scannedHarnesses (never wipes its catalog).
  const errorPosts: any[] = [];
  const errorReportRegistry = new HostHarnessScannerRegistry()
    .register({
      id: 'codex',
      displayName: 'Codex',
      resumable: true,
      scan: async () => { throw new Error('boom'); },
    })
    .register({ id: 'claude-code', displayName: 'Claude Code', resumable: true, scan: async () => claude2 });
  const errorReport = await errorReportRegistry.scanWithReport({ limit: 50 });
  expect(errorReport.failedHarnesses).toEqual(['codex']);
  expect(errorReport.completeHarnesses).toEqual(['claude-code']);
  await runHostSessionSyncLoop({
    gatewayUrl: 'https://cloud.example.test',
    deviceId: 'dev-loop-prune-error',
    auth: { type: 'node', nodeToken: 'node-secret' },
    registry: errorReportRegistry,
    continuationRegistry: new HostHarnessContinuationRegistry(),
    limit: 50,
    batchSize: 5,
    once: true,
    fetchImpl: (async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      errorPosts.push(body);
      return new Response(JSON.stringify({ syncedCount: body.sessions.length, pruned: 0 }), { status: 200 });
    }) as typeof fetch,
  });
  expect(errorPosts).toHaveLength(1);
  expect(errorPosts[0].pruneMissing).toBe(true);
  expect(errorPosts[0].scannedHarnesses).toEqual(['claude-code']);
  expect(errorPosts[0].keepSessions).toHaveLength(2);

  // Case 8: Mixed-case harnessIds filter still finds lowercase scanner instead of returning [].
  const mixedCasePosts: any[] = [];
  await runHostSessionSyncLoop({
    gatewayUrl: 'https://cloud.example.test',
    deviceId: 'dev-loop-prune-mixed',
    auth: { type: 'node', nodeToken: 'node-secret' },
    registry: new HostHarnessScannerRegistry().register({
      id: 'codex',
      displayName: 'Codex',
      resumable: true,
      scan: async () => [s1],
    }),
    continuationRegistry: new HostHarnessContinuationRegistry(),
    harnessIds: ['Codex'],
    limit: 50,
    batchSize: 5,
    once: true,
    fetchImpl: (async (_url, init) => {
      mixedCasePosts.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ syncedCount: 1, pruned: 0 }), { status: 200 });
    }) as typeof fetch,
  });
  expect(mixedCasePosts).toHaveLength(1);
  expect(mixedCasePosts[0].pruneMissing).toBe(true);
  expect(mixedCasePosts[0].scannedHarnesses).toEqual(['codex']);
  expect(mixedCasePosts[0].sessions.map((s: any) => s.nativeSessionId)).toEqual(['cx-prune-1']);
  expect(mixedCasePosts[0].keepSessions).toEqual([{ harnessId: 'codex', nativeSessionId: 'cx-prune-1' }]);

  // Case 9: Real Mac mini shape (19 AGY + 12 Claude + 2 Codex + empty opencode/pi, limit=50, batchSize=5)
  // sends pruneMissing + all 5 complete harnesses + all 33 keepSessions on chunk 7.
  const agy19 = Array.from({ length: 19 }, (_, i) => makeSession({
    harnessId: 'antigravity',
    nativeSessionId: `agy-mini-${i}`,
    updatedAt: new Date(baseMs + i * 1_000).toISOString(),
  }));
  const claude12 = Array.from({ length: 12 }, (_, i) => makeSession({
    harnessId: 'claude-code',
    nativeSessionId: `cc-mini-${i}`,
    updatedAt: new Date(baseMs + i * 1_000).toISOString(),
  }));
  const codex2 = Array.from({ length: 2 }, (_, i) => makeSession({
    harnessId: 'codex',
    nativeSessionId: `cx-mini-${i}`,
    updatedAt: new Date(baseMs + i * 1_000).toISOString(),
  }));
  const miniPosts: any[] = [];
  await runHostSessionSyncLoop({
    gatewayUrl: 'https://cloud.example.test',
    deviceId: 'dev-loop-prune-mini',
    auth: { type: 'node', nodeToken: 'node-secret' },
    registry: new HostHarnessScannerRegistry()
      .register({ id: 'antigravity', displayName: 'Antigravity', resumable: true, scan: async () => agy19 })
      .register({ id: 'claude-code', displayName: 'Claude Code', resumable: true, scan: async () => claude12 })
      .register({ id: 'codex', displayName: 'Codex', resumable: true, scan: async () => codex2 })
      .register({ id: 'opencode', displayName: 'OpenCode', resumable: true, scan: async () => [] })
      .register({ id: 'pi', displayName: 'Pi', resumable: true, scan: async () => [] }),
    continuationRegistry: new HostHarnessContinuationRegistry(),
    limit: 50,
    batchSize: 5,
    once: true,
    fetchImpl: (async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      miniPosts.push(body);
      return new Response(JSON.stringify({ syncedCount: body.sessions.length, pruned: 0 }), { status: 200 });
    }) as typeof fetch,
  });
  expect(miniPosts).toHaveLength(7);
  expect(miniPosts.slice(0, 6).every((p) => p.pruneMissing === undefined && p.keepSessions === undefined)).toBe(true);
  expect(miniPosts[6].pruneMissing).toBe(true);
  expect(miniPosts[6].scannedHarnesses.sort()).toEqual(['antigravity', 'claude-code', 'codex', 'opencode', 'pi']);
  expect(miniPosts[6].keepSessions).toHaveLength(33);
});
