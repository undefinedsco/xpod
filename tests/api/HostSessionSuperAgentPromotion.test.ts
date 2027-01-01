import { describe, expect, it, vi } from 'vitest';
import {
  SuperAgentAlignmentStatus,
  SuperAgentBindingStatus,
  superAgentBindingResource,
  superAgentBindingResourceId,
} from '@undefineds.co/models';
import {
  buildPodAuthorityAlignmentEnvelope,
  deriveHostSessionCatalogKey,
  HostSessionSuperAgentService,
  SUPERAGENT_ENVELOPE_MAX_CHARS,
  type HostSessionCatalogEntry,
} from '../../src/api/service/host-sessions';
import type { HostSessionSyncContext } from '../../src/api/service/HostSessionSyncService';

function createFakePodDb() {
  const store = new Map<string, Record<string, unknown>>();
  let initCalls = 0;
  let selectCalls = 0;

  const db = {
    async init() {
      initCalls += 1;
    },
    async findById(table: unknown, id: string) {
      expect(table).toBe(superAgentBindingResource);
      const row = store.get(id);
      return row ? { ...row } : null;
    },
    async updateById(table: unknown, id: string, updates: Record<string, unknown>) {
      expect(table).toBe(superAgentBindingResource);
      const existing = store.get(id) ?? { id };
      store.set(id, { ...existing, ...updates });
    },
    select() {
      return {
        from(table: unknown) {
          expect(table).toBe(superAgentBindingResource);
          return {
            async execute() {
              selectCalls += 1;
              return Array.from(store.values(), (row) => ({ ...row }));
            },
          };
        },
      };
    },
    insert(table: unknown) {
      expect(table).toBe(superAgentBindingResource);
      return {
        values(row: Record<string, unknown>) {
          for (const [k, v] of Object.entries(row)) {
            expect(v, `insert key ${k} must not be null/undefined`).not.toBeNull();
            expect(v, `insert key ${k} must not be null/undefined`).not.toBeUndefined();
          }
          return {
            async execute() {
              store.set(String(row.id), { ...row });
            },
          };
        },
      };
    },
  };

  return {
    db,
    store,
    getInitCalls: () => initCalls,
    getSelectCalls: () => selectCalls,
  };
}

function makeCatalogEntry(overrides: Partial<HostSessionCatalogEntry> = {}): HostSessionCatalogEntry {
  return {
    sessionKey: 'hs_codex_sa_1',
    ownerWebId: 'https://id.undefineds.cn/gbb-cloud/profile/card#me',
    podUrl: 'https://id.undefineds.cn/gbb-cloud/',
    harnessId: 'codex',
    harnessName: 'Codex',
    nativeSessionId: '01a27d70-8a63-7ca1-ad5e-5d73af831658',
    title: 'SuperAgent 运维 · mini',
    deviceId: 'dev_mini',
    hostId: 'dev_mini',
    hostName: 'Mac-mini.local',
    cwd: '/Users/gbb/develop/xpod',
    status: 'completed',
    sessionStatus: 'completed',
    resumable: true,
    canTakeover: true,
    canFork: false,
    messageCount: 10,
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T16:47:59.000Z',
    syncedAt: '2027-01-01T09:00:00.000Z',
    surfaceRole: 'worker',
    hideableAsWorker: true,
    source: 'host-harness',
    ...overrides,
  };
}

const CONTEXT: HostSessionSyncContext = {
  auth: {
    type: 'solid',
    webId: 'https://id.undefineds.cn/gbb-cloud/profile/card#me',
    authorizedPodUrl: 'https://id.undefineds.cn/gbb-cloud/',
  },
  podUrl: 'https://id.undefineds.cn/gbb-cloud/',
};

describe('HostSessionSuperAgentService', () => {
  it('builds a bounded Pod authority alignment envelope using real xpod CLI commands and no hardcoded project path', () => {
    const envelope = buildPodAuthorityAlignmentEnvelope({
      podUrl: 'https://id.undefineds.cn/gbb-cloud',
      webId: 'https://id.undefineds.cn/gbb-cloud/profile/card#me',
      sessionKey: 'hs_codex_sa_1',
      harnessId: 'codex',
      nativeSessionId: '01a27d70-8a63-7ca1-ad5e-5d73af831658',
      deviceId: 'dev_mini',
      cwd: '/Users/gbb/develop/xpod',
    });

    expect(envelope.prompt.length).toBeLessThanOrEqual(SUPERAGENT_ENVELOPE_MAX_CHARS);
    expect(envelope.authorityRoot).toBe('https://id.undefineds.cn/gbb-cloud/');
    expect(envelope.roadmapUrl).toBeUndefined();
    expect(envelope.metaRulesUrl).toBeUndefined();
    expect(envelope.agentsDocUrl).toBe('https://id.undefineds.cn/gbb-cloud/agents/__secretary__/AGENTS.md');
    expect(envelope.prompt).toContain('xpod auth status --json');
    expect(envelope.prompt).toContain('xpod list projects/');
    expect(envelope.prompt).toContain('xpod get <path>');
    expect(envelope.prompt).toContain('xpod head <path>');
    expect(envelope.prompt).toContain('xpod put <path> --from <file> --if-match <etag>');
    expect(envelope.prompt).toContain('xpod rdf sparql <query>');
    expect(envelope.prompt).toContain('xpod task ...');
    expect(envelope.prompt).not.toContain('xpod obj');
    expect(envelope.prompt).not.toContain('projects/linx-pod/');
    expect(envelope.prompt).not.toContain('pod_read_file');
    expect(envelope.skillsChecksum).toMatch(/^sha256-[a-f0-9]{16}$/);
  });

  it('accepts safe controlRecordPath and projectPath overrides and rejects unsafe paths', () => {
    const withProject = buildPodAuthorityAlignmentEnvelope({
      podUrl: 'https://id.undefineds.cn/gbb-cloud',
      webId: 'https://id.undefineds.cn/gbb-cloud/profile/card#me',
      sessionKey: 'hs_codex_sa_1',
      harnessId: 'codex',
      nativeSessionId: '01a27d70-8a63-7ca1-ad5e-5d73af831658',
      deviceId: 'dev_mini',
      projectPath: 'projects/acme',
    });
    expect(withProject.roadmapUrl).toBe('https://id.undefineds.cn/gbb-cloud/projects/acme/ROADMAP.md');
    expect(withProject.metaRulesUrl).toBe('https://id.undefineds.cn/gbb-cloud/projects/acme/wiki/symphony-meta-rules.md');
    expect(withProject.prompt).toContain('https://id.undefineds.cn/gbb-cloud/projects/acme/ROADMAP.md');

    const withControlRecord = buildPodAuthorityAlignmentEnvelope({
      podUrl: 'https://id.undefineds.cn/gbb-cloud',
      webId: 'https://id.undefineds.cn/gbb-cloud/profile/card#me',
      sessionKey: 'hs_codex_sa_1',
      harnessId: 'codex',
      nativeSessionId: '01a27d70-8a63-7ca1-ad5e-5d73af831658',
      deviceId: 'dev_mini',
      controlRecordPath: 'projects/custom/STATUS.md',
    });
    expect(withControlRecord.roadmapUrl).toBe('https://id.undefineds.cn/gbb-cloud/projects/custom/STATUS.md');
    expect(withControlRecord.metaRulesUrl).toBeUndefined();

    for (const unsafe of [
      '../secret.md',
      '/etc/passwd',
      'https://evil.example/ROADMAP.md',
      'projects/a/../b.md',
      'projects/a\\b.md',
      'projects/a.md?x=1',
      '%2e%2e/secret.md',
      'projects/%2f..',
      'projects/a%5cb.md',
      'projects/a%00b.md',
      'projects/bad%ZZ.md',
      '\tprojects/a.md',
    ]) {
      expect(() => buildPodAuthorityAlignmentEnvelope({
        podUrl: 'https://id.undefineds.cn/gbb-cloud',
        webId: 'https://id.undefineds.cn/gbb-cloud/profile/card#me',
        sessionKey: 'hs_codex_sa_1',
        harnessId: 'codex',
        nativeSessionId: '01a27d70-8a63-7ca1-ad5e-5d73af831658',
        deviceId: 'dev_mini',
        controlRecordPath: unsafe,
      })).toThrow();
    }
  });

  it('registers SuperAgentBinding against the forked session (and leaves original unpromoted)', async () => {
    const fakePod = createFakePodDb();
    const original = makeCatalogEntry({
      sessionKey: 'hs_codex_orig',
      nativeSessionId: 'native-orig-1',
      canFork: true,
    });
    const continueSession = vi.fn()
      .mockResolvedValueOnce({
        statusCode: 200,
        payload: {
          ok: true,
          sessionKey: original.sessionKey,
          forkedThreadId: 'hs_fork_001',
          newNativeSessionId: 'native-fork-1',
          replyText: 'Fork aligned',
          transportId: 'relay',
        },
      })
      .mockResolvedValueOnce({
        statusCode: 200,
        payload: {
          ok: true,
          sessionKey: original.sessionKey,
          newNativeSessionId: 'native-rotated-2',
          replyText: 'Rotated aligned',
          transportId: 'relay',
        },
      })
      .mockResolvedValueOnce({
        statusCode: 503,
        payload: { error: 'device_offline', message: 'Device offline' },
      });

    const service = new HostSessionSuperAgentService({
      syncService: {
        openPodDb: async () => ({
          db: fakePod.db,
          podUrl: 'https://id.undefineds.cn/gbb-cloud/',
          webId: 'https://id.undefineds.cn/gbb-cloud/profile/card#me',
          podFetch: fetch,
        }),
        ensureInitialized: async () => {},
      },
      dataPlane: {
        listSessions: async () => ({
          podUrl: 'https://id.undefineds.cn/gbb-cloud/',
          storage: 'catalog',
          harnesses: [],
          sessions: [{ ...original, deviceOnline: true }],
        }),
        continueSession,
      },
    });

    const forked = await service.promoteSession(CONTEXT, original.sessionKey, { mode: 'fork' });
    expect(forked.statusCode).toBe(200);
    expect(forked.payload.ok).toBe(true);
    expect(forked.payload.forked).toBe(true);
    expect(forked.payload.sourceSessionKey).toBe(original.sessionKey);
    expect((forked.payload.binding as any).sessionKey).toBe('hs_fork_001');
    expect((forked.payload.binding as any).nativeSessionId).toBe('native-fork-1');
    expect(fakePod.store.has(superAgentBindingResourceId(original.sessionKey))).toBe(false);
    expect(fakePod.store.has(superAgentBindingResourceId('hs_fork_001'))).toBe(true);

    // Non-fork continuation returning a different newNativeSessionId binds the derived sessionKey without [分支] prefix.
    const rotated = await service.promoteSession(CONTEXT, original.sessionKey, { mode: 'resume' });
    const derivedKey = deriveHostSessionCatalogKey(original.deviceId, original.harnessId, 'native-rotated-2');
    expect(rotated.statusCode).toBe(200);
    expect((rotated.payload.binding as any).sessionKey).toBe(derivedKey);
    expect((rotated.payload.binding as any).nativeSessionId).toBe('native-rotated-2');
    expect((rotated.payload.binding as any).title).toBe(original.title);
    expect(fakePod.store.has(superAgentBindingResourceId(original.sessionKey))).toBe(false);
    expect(fakePod.store.has(superAgentBindingResourceId(derivedKey))).toBe(true);

    // Failed fork leaves original session unpromoted.
    const failedFork = await service.promoteSession(CONTEXT, original.sessionKey, { mode: 'fork' });
    expect(failedFork.statusCode).toBe(503);
    expect(failedFork.payload.ok).toBe(false);
    expect(fakePod.store.has(superAgentBindingResourceId(original.sessionKey))).toBe(false);

    // align: false with mode: 'fork' is rejected with 400 without touching Pod.
    const alignFalseFork = await service.promoteSession(CONTEXT, original.sessionKey, { mode: 'fork', align: false });
    expect(alignFalseFork.statusCode).toBe(400);
    expect(alignFalseFork.payload.error).toBe('invalid_promote_options');
    expect(fakePod.store.has(superAgentBindingResourceId(original.sessionKey))).toBe(false);
  });

  it('handles queued forks and 200 forks missing a distinct session id without mutating original', async () => {
    const fakePod = createFakePodDb();
    const original = makeCatalogEntry({
      sessionKey: 'hs_codex_fork_edge',
      nativeSessionId: 'native-edge-1',
      canFork: true,
    });
    const continueSession = vi.fn()
      .mockResolvedValueOnce({
        statusCode: 202,
        payload: { ok: true, queued: true, jobId: 'job_fork_1', transportId: 'relay' },
      })
      .mockResolvedValueOnce({
        statusCode: 200,
        payload: { ok: true, sessionKey: original.sessionKey, forkedThreadId: original.sessionKey, threadId: original.sessionKey },
      })
      .mockResolvedValueOnce({
        statusCode: 200,
        payload: { ok: true, sessionKey: original.sessionKey, forkedThreadId: original.sessionKey, threadId: 'hs_fork_via_threadid' },
      });

    const service = new HostSessionSuperAgentService({
      syncService: {
        openPodDb: async () => ({
          db: fakePod.db,
          podUrl: 'https://id.undefineds.cn/gbb-cloud/',
          webId: 'https://id.undefineds.cn/gbb-cloud/profile/card#me',
          podFetch: fetch,
        }),
        ensureInitialized: async () => {},
      },
      dataPlane: {
        listSessions: async () => ({
          podUrl: 'https://id.undefineds.cn/gbb-cloud/',
          storage: 'catalog',
          harnesses: [],
          sessions: [{ ...original, deviceOnline: true }],
        }),
        continueSession,
      },
    });

    const queued = await service.promoteSession(CONTEXT, original.sessionKey, { mode: 'fork' });
    expect(queued.statusCode).toBe(202);
    expect(queued.payload.forkPending).toBe(true);
    expect(fakePod.store.size).toBe(0);

    const missingId = await service.promoteSession(CONTEXT, original.sessionKey, { mode: 'fork' });
    expect(missingId.statusCode).toBe(502);
    expect(missingId.payload.error).toBe('fork_session_missing');
    expect(fakePod.store.size).toBe(0);

    // When forkedThreadId equals original sessionKey, threadId is still inspected for the distinct forked key.
    const viaThreadId = await service.promoteSession(CONTEXT, original.sessionKey, { mode: 'fork' });
    expect(viaThreadId.statusCode).toBe(200);
    expect((viaThreadId.payload.binding as any).sessionKey).toBe('hs_fork_via_threadid');
    expect((viaThreadId.payload.binding as any).title).toBe(`[分支] ${original.title}`);
    expect(fakePod.store.has(superAgentBindingResourceId(original.sessionKey))).toBe(false);
    expect(fakePod.store.has(superAgentBindingResourceId('hs_fork_via_threadid'))).toBe(true);
  });

  it('caches binding overlay reads within TTL and invalidates immediately on promote/demote', async () => {
    const fakePod = createFakePodDb();
    let nowMs = Date.parse('2027-01-01T10:00:00.000Z');
    const entry = makeCatalogEntry({ sessionKey: 'hs_codex_cache_1' });
    const openPodDb = vi.fn(async () => ({
      db: fakePod.db,
      podUrl: 'https://id.undefineds.cn/gbb-cloud/',
      webId: 'https://id.undefineds.cn/gbb-cloud/profile/card#me',
      podFetch: fetch,
    }));
    const continueSession = vi.fn().mockResolvedValue({
      statusCode: 200,
      payload: { ok: true, replyText: 'Aligned', transportId: 'relay' },
    });

    const service = new HostSessionSuperAgentService({
      syncService: {
        openPodDb,
        ensureInitialized: async () => {},
      },
      dataPlane: {
        listSessions: async () => ({
          podUrl: 'https://id.undefineds.cn/gbb-cloud/',
          storage: 'catalog',
          harnesses: [],
          sessions: [{ ...entry, deviceOnline: true }],
        }),
        continueSession,
      },
      now: () => new Date(nowMs),
      bindingsCacheTtlMs: 60_000,
      bindingsCacheMaxEntries: 2,
    });

    // Cold read + 4 repeated polls should trigger only 1 Pod read.
    for (let i = 0; i < 5; i += 1) {
      const enriched = await service.enrichSessions(CONTEXT, [entry]);
      expect(enriched[0]?.superagent).toBeUndefined();
    }
    expect(fakePod.getSelectCalls()).toBe(1);
    expect(openPodDb).toHaveBeenCalledTimes(1);

    // Promote must invalidate immediately without waiting for TTL.
    await service.promoteSession(CONTEXT, entry.sessionKey);
    const afterPromote = await service.enrichSessions(CONTEXT, [entry]);
    expect(afterPromote[0]?.superagent?.status).toBe(SuperAgentBindingStatus.PROMOTED);
    expect(fakePod.getSelectCalls()).toBe(2);

    // Repeated reads stay cached.
    await service.enrichSessions(CONTEXT, [entry]);
    await service.listBindings(CONTEXT);
    expect(fakePod.getSelectCalls()).toBe(2);

    // Demote must invalidate immediately too.
    await service.demoteSession(CONTEXT, entry.sessionKey);
    const afterDemote = await service.enrichSessions(CONTEXT, [entry]);
    expect(afterDemote[0]?.superagent?.status).toBe(SuperAgentBindingStatus.DEMOTED);
    expect(fakePod.getSelectCalls()).toBe(3);

    // Advancing past TTL triggers a fresh Pod read.
    nowMs += 60_001;
    await service.enrichSessions(CONTEXT, [entry]);
    expect(fakePod.getSelectCalls()).toBe(4);
  });

  it('bounds cache size and deduplicates concurrent reads for the same owner', async () => {
    const fakePod = createFakePodDb();
    let releaseRead!: () => void;
    const gate = new Promise<void>((resolve) => { releaseRead = resolve; });
    const entry = makeCatalogEntry({ sessionKey: 'hs_codex_dedup_1' });

    const service = new HostSessionSuperAgentService({
      syncService: {
        openPodDb: async () => {
          await gate;
          return {
            db: fakePod.db,
            podUrl: 'https://id.undefineds.cn/gbb-cloud/',
            webId: 'https://id.undefineds.cn/gbb-cloud/profile/card#me',
            podFetch: fetch,
          };
        },
        ensureInitialized: async () => {},
      },
      dataPlane: {
        listSessions: async () => ({
          podUrl: 'https://id.undefineds.cn/gbb-cloud/',
          storage: 'catalog',
          harnesses: [],
          sessions: [{ ...entry, deviceOnline: true }],
        }),
        continueSession: vi.fn(),
      },
      bindingsCacheTtlMs: 60_000,
      bindingsCacheMaxEntries: 1,
    });

    const p1 = service.enrichSessions(CONTEXT, [entry]);
    const p2 = service.enrichSessions(CONTEXT, [entry]);
    const p3 = service.enrichSessions(CONTEXT, [entry]);
    releaseRead();
    await Promise.all([p1, p2, p3]);
    expect(fakePod.getSelectCalls()).toBe(1);

    // A different owner evicts the first due to maxEntries: 1.
    const otherContext: HostSessionSyncContext = {
      auth: {
        type: 'solid',
        webId: 'https://id.undefineds.cn/other/profile/card#me',
        authorizedPodUrl: 'https://id.undefineds.cn/other/',
      },
      podUrl: 'https://id.undefineds.cn/other/',
    };
    await service.enrichSessions(otherContext, [entry]);
    expect(fakePod.getSelectCalls()).toBe(2);
    await service.enrichSessions(CONTEXT, [entry]);
    expect(fakePod.getSelectCalls()).toBe(3);
  });

  it('rejects invalid controlRecordPath in promoteSession with 400 before touching Pod', async () => {
    const fakePod = createFakePodDb();
    const continueSession = vi.fn();
    const service = new HostSessionSuperAgentService({
      syncService: {
        openPodDb: async () => ({
          db: fakePod.db,
          podUrl: 'https://id.undefineds.cn/gbb-cloud/',
          webId: 'https://id.undefineds.cn/gbb-cloud/profile/card#me',
          podFetch: fetch,
        }),
        ensureInitialized: async () => {},
      },
      dataPlane: {
        listSessions: async () => ({
          podUrl: 'https://id.undefineds.cn/gbb-cloud/',
          storage: 'catalog',
          harnesses: [],
          sessions: [{ ...makeCatalogEntry(), deviceOnline: true }],
        }),
        continueSession,
      },
    });

    const result = await service.promoteSession(CONTEXT, 'hs_codex_sa_1', {
      controlRecordPath: '../outside.md',
    });
    expect(result.statusCode).toBe(400);
    expect(result.payload.error).toBe('invalid_control_path');
    expect(fakePod.store.size).toBe(0);
    expect(continueSession).not.toHaveBeenCalled();
  });

  it('recovers inFlightReads after a hanging Pod read times out (for both failOpen and strict callers)', async () => {
    const fakePod = createFakePodDb();
    let callCount = 0;
    const entry = makeCatalogEntry({ sessionKey: 'hs_codex_recover_1' });
    const continueSession = vi.fn().mockResolvedValue({
      statusCode: 200,
      payload: { ok: true, replyText: 'Aligned', transportId: 'relay' },
    });

    const service = new HostSessionSuperAgentService({
      syncService: {
        openPodDb: async () => {
          callCount += 1;
          if (callCount <= 2) {
            return new Promise(() => {});
          }
          return {
            db: fakePod.db,
            podUrl: 'https://id.undefineds.cn/gbb-cloud/',
            webId: 'https://id.undefineds.cn/gbb-cloud/profile/card#me',
            podFetch: fetch,
          };
        },
        ensureInitialized: async () => {},
      },
      dataPlane: {
        listSessions: async () => ({
          podUrl: 'https://id.undefineds.cn/gbb-cloud/',
          storage: 'catalog',
          harnesses: [],
          sessions: [{ ...entry, deviceOnline: true }],
        }),
        continueSession,
      },
      bindingsReadTimeoutMs: 25,
      bindingsCacheTtlMs: 60_000,
    });

    // 1. First hanging read times out under failOpen and MUST evict inFlightReads.
    const first = await service.enrichSessions(CONTEXT, [entry]);
    expect(first).toEqual([entry]);
    expect(callCount).toBe(1);

    // 2. Strict caller (no failOpen) must NOT reuse the hung promise forever; it runs a fresh read and rejects on timeout.
    await expect(service.listBindings(CONTEXT)).rejects.toThrow(/timed out/i);
    expect(callCount).toBe(2);

    // 3. Once Pod recovers, the next call triggers a fresh read and succeeds.
    const promoted = await service.promoteSession(CONTEXT, entry.sessionKey);
    expect(promoted.statusCode).toBe(200);
    const recovered = await service.enrichSessions(CONTEXT, [entry]);
    expect(recovered[0]?.superagent?.status).toBe(SuperAgentBindingStatus.PROMOTED);
    expect(fakePod.getSelectCalls()).toBe(1);
  });

  it('does not repopulate cache when a stale in-flight read resolves after invalidation', async () => {
    const fakePod = createFakePodDb();
    let releaseStaleRead!: () => void;
    const staleGate = new Promise<void>((resolve) => { releaseStaleRead = resolve; });
    let openCount = 0;
    const entry = makeCatalogEntry({ sessionKey: 'hs_codex_epoch_1' });

    const service = new HostSessionSuperAgentService({
      syncService: {
        openPodDb: async () => {
          openCount += 1;
          if (openCount === 1) {
            await staleGate;
          }
          return {
            db: fakePod.db,
            podUrl: 'https://id.undefineds.cn/gbb-cloud/',
            webId: 'https://id.undefineds.cn/gbb-cloud/profile/card#me',
            podFetch: fetch,
          };
        },
        ensureInitialized: async () => {},
      },
      dataPlane: {
        listSessions: async () => ({
          podUrl: 'https://id.undefineds.cn/gbb-cloud/',
          storage: 'catalog',
          harnesses: [],
          sessions: [{ ...entry, deviceOnline: true }],
        }),
        continueSession: vi.fn(),
      },
      bindingsCacheTtlMs: 60_000,
    });

    const stalePromise = service.listBindings(CONTEXT);
    // Invalidate while the read is still in flight.
    service.invalidateBindingsCache(CONTEXT);
    releaseStaleRead();
    await stalePromise;
    expect(fakePod.getSelectCalls()).toBe(1);

    // Because the epoch advanced, the stale result must NOT have populated cache.
    await service.listBindings(CONTEXT);
    expect(fakePod.getSelectCalls()).toBe(2);
  });

  it('fails open when enriching catalog list if Pod storage times out', async () => {
    const service = new HostSessionSuperAgentService({
      syncService: {
        openPodDb: () => new Promise(() => {}),
        ensureInitialized: async () => {},
      },
      dataPlane: {
        listSessions: async () => ({
          podUrl: 'https://id.undefineds.cn/gbb-cloud/',
          storage: 'catalog',
          harnesses: [],
          sessions: [],
        }),
        continueSession: vi.fn(),
      },
      bindingsReadTimeoutMs: 25,
    });

    const entry = makeCatalogEntry();
    const enriched = await service.enrichSessions(CONTEXT, [entry]);
    expect(enriched).toEqual([entry]);
  });

  it('fails closed with 400 session_not_promotable for non-resumable sessions without touching Pod', async () => {
    const fakePod = createFakePodDb();
    const continueSession = vi.fn();
    const service = new HostSessionSuperAgentService({
      syncService: {
        openPodDb: async () => ({
          db: fakePod.db,
          podUrl: 'https://id.undefineds.cn/gbb-cloud/',
          webId: 'https://id.undefineds.cn/gbb-cloud/profile/card#me',
          podFetch: fetch,
        }),
        ensureInitialized: async () => {},
      },
      dataPlane: {
        listSessions: async () => ({
          podUrl: 'https://id.undefineds.cn/gbb-cloud/',
          storage: 'catalog',
          harnesses: [],
          sessions: [{ ...makeCatalogEntry({ sessionKey: 'hs_desktop_ro', harnessId: 'antigravity', resumable: false }), deviceOnline: true }],
        }),
        continueSession,
      },
    });

    const result = await service.promoteSession(CONTEXT, 'hs_desktop_ro');
    expect(result.statusCode).toBe(400);
    expect(result.payload.error).toBe('session_not_promotable');
    expect(fakePod.store.size).toBe(0);
    expect(continueSession).not.toHaveBeenCalled();
  });

  it('promotes, aligns (200 completed & 200 queued), enriches, and demotes authoritatively via Pod', async () => {
    const fakePod = createFakePodDb();
    const continueSession = vi.fn()
      .mockResolvedValueOnce({
        statusCode: 200,
        payload: { ok: true, replyText: 'Aligned with Pod ROADMAP.md', transportId: 'relay' },
      })
      .mockResolvedValueOnce({
        statusCode: 200,
        payload: { ok: true, queued: true, queuedMessageId: 'q_1', transportId: 'relay' },
      });

    const codexEntry = makeCatalogEntry();
    const agyEntry = makeCatalogEntry({
      sessionKey: 'hs_agy_sec_1',
      harnessId: 'antigravity',
      harnessName: 'Antigravity',
      nativeSessionId: 'agy-cli-123',
      title: 'secretary-cli',
    });

    const service = new HostSessionSuperAgentService({
      syncService: {
        openPodDb: async () => ({
          db: fakePod.db,
          podUrl: 'https://id.undefineds.cn/gbb-cloud/',
          webId: 'https://id.undefineds.cn/gbb-cloud/profile/card#me',
          podFetch: fetch,
        }),
        ensureInitialized: async () => {},
      },
      dataPlane: {
        listSessions: async () => ({
          podUrl: 'https://id.undefineds.cn/gbb-cloud/',
          storage: 'catalog',
          harnesses: [],
          sessions: [
            { ...codexEntry, deviceOnline: true },
            { ...agyEntry, deviceOnline: true },
          ],
        }),
        continueSession,
      },
    });

    const codexPromoted = await service.promoteSession(CONTEXT, codexEntry.sessionKey, { model: 'gpt-6-luna' });
    expect(codexPromoted.statusCode).toBe(200);
    expect(codexPromoted.payload.ok).toBe(true);
    expect((codexPromoted.payload.superagent as any).status).toBe(SuperAgentBindingStatus.PROMOTED);
    expect((codexPromoted.payload.superagent as any).alignmentStatus).toBe(SuperAgentAlignmentStatus.ALIGNED);
    expect((codexPromoted.payload.superagent as any).resourceId).toBe(superAgentBindingResourceId(codexEntry.sessionKey));
    expect(continueSession).toHaveBeenNthCalledWith(
      1,
      CONTEXT,
      codexEntry.sessionKey,
      expect.objectContaining({ mode: 'resume', model: 'gpt-6-luna' }),
    );

    const agyPromoted = await service.promoteSession(CONTEXT, agyEntry.sessionKey);
    expect(agyPromoted.statusCode).toBe(200);
    expect((agyPromoted.payload.superagent as any).alignmentStatus).toBe(SuperAgentAlignmentStatus.QUEUED);

    const enriched = await service.enrichSessions(CONTEXT, [codexEntry, agyEntry]);
    expect(enriched[0]?.superagent?.status).toBe(SuperAgentBindingStatus.PROMOTED);
    expect(enriched[1]?.superagent?.alignmentStatus).toBe(SuperAgentAlignmentStatus.QUEUED);

    const demoted = await service.demoteSession(CONTEXT, codexEntry.sessionKey);
    expect(demoted.statusCode).toBe(200);
    expect((demoted.payload.superagent as any).status).toBe(SuperAgentBindingStatus.DEMOTED);

    const activeOnly = await service.listBindings(CONTEXT);
    expect(activeOnly.map((b) => b.sessionKey)).toEqual([agyEntry.sessionKey]);
    const withDemoted = await service.listBindings(CONTEXT, { includeDemoted: true });
    expect(withDemoted).toHaveLength(2);
  });

  it('fails open when enriching catalog list if Pod storage is unavailable', async () => {
    const service = new HostSessionSuperAgentService({
      syncService: {
        openPodDb: async () => {
          throw new Error('Pod temporarily unreachable');
        },
        ensureInitialized: async () => {},
      },
      dataPlane: {
        listSessions: async () => ({
          podUrl: 'https://id.undefineds.cn/gbb-cloud/',
          storage: 'catalog',
          harnesses: [],
          sessions: [],
        }),
        continueSession: vi.fn(),
      },
    });

    const entry = makeCatalogEntry();
    const enriched = await service.enrichSessions(CONTEXT, [entry]);
    expect(enriched).toEqual([entry]);
  });
});
