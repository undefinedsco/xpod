import { describe, expect, it, vi } from 'vitest';
import {
  SuperAgentAlignmentStatus,
  SuperAgentBindingStatus,
  superAgentBindingResource,
  superAgentBindingResourceId,
} from '@undefineds.co/models';
import {
  buildPodAuthorityAlignmentEnvelope,
  HostSessionSuperAgentService,
  SUPERAGENT_ENVELOPE_MAX_CHARS,
  type HostSessionCatalogEntry,
} from '../../src/api/service/host-sessions';
import type { HostSessionSyncContext } from '../../src/api/service/HostSessionSyncService';

function createFakePodDb() {
  const store = new Map<string, Record<string, unknown>>();
  let initCalls = 0;

  const extractIdFromWhere = (expr: any): string | undefined => {
    if (!expr) return undefined;
    if (typeof expr === 'string') return expr;
    if (typeof expr.value === 'string') return expr.value;
    if (typeof expr.right === 'string') return expr.right;
    if (expr.right && typeof expr.right.value === 'string') return expr.right.value;
    if (Array.isArray(expr.queryChunks)) {
      for (const chunk of expr.queryChunks) {
        if (chunk && typeof chunk === 'object' && 'value' in chunk && typeof chunk.value === 'string') {
          return chunk.value;
        }
      }
    }
    return undefined;
  };

  const db = {
    async init() {
      initCalls += 1;
    },
    select() {
      return {
        from(table: unknown) {
          expect(table).toBe(superAgentBindingResource);
          return {
            async execute() {
              return Array.from(store.values(), (row) => ({ ...row }));
            },
            where(expr: any) {
              return {
                async execute() {
                  const id = extractIdFromWhere(expr);
                  if (!id) return [];
                  const row = store.get(id);
                  return row ? [{ ...row }] : [];
                },
              };
            },
          };
        },
      };
    },
    insert(table: unknown) {
      expect(table).toBe(superAgentBindingResource);
      return {
        values(row: Record<string, unknown>) {
          return {
            async execute() {
              store.set(String(row.id), { ...row });
            },
          };
        },
      };
    },
    update(table: unknown) {
      expect(table).toBe(superAgentBindingResource);
      return {
        set(updates: Record<string, unknown>) {
          return {
            where(expr: any) {
              return {
                async execute() {
                  const id = extractIdFromWhere(expr);
                  if (!id) return;
                  const existing = store.get(id) ?? { id };
                  store.set(id, { ...existing, ...updates });
                },
              };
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
  it('builds a bounded Pod authority alignment envelope using xpod CLI (never pod_read_file)', () => {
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
    expect(envelope.roadmapUrl).toBe('https://id.undefineds.cn/gbb-cloud/projects/linx-pod/ROADMAP.md');
    expect(envelope.agentsDocUrl).toBe('https://id.undefineds.cn/gbb-cloud/agents/__secretary__/AGENTS.md');
    expect(envelope.prompt).toContain('xpod auth status --json');
    expect(envelope.prompt).toContain('xpod get <url>');
    expect(envelope.prompt).toContain('xpod put <url> --from <file> --if-match <etag>');
    expect(envelope.prompt).not.toContain('pod_read_file');
    expect(envelope.skillsChecksum).toMatch(/^sha256-[a-f0-9]{16}$/);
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
