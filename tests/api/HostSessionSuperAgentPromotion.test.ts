import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiServer } from '../../src/api/ApiServer';
import { registerHostSessionRoutes } from '../../src/api/handlers/HostSessionSyncHandler';
import type { AuthMiddleware } from '../../src/api/middleware/AuthMiddleware';
import {
  buildDemotionNotice,
  buildPodAuthorityAlignmentEnvelope,
  CloudBrokerRelayTransport,
  computeSuperAgentSkillsHash,
  HostSessionDataPlane,
  HostTransportRouter,
  InMemoryHostSessionCatalogStore,
  redactShortError,
  SUPERAGENT_ENVELOPE_MAX_CHARS,
  validateSameOriginPodUrl,
} from '../../src/api/service/host-sessions';
import { HostSessionContinueBroker } from '../../src/api/service/HostSessionContinueBroker';

const ALICE_WEB_ID = 'https://id.example/alice/profile/card#me';
const ALICE_POD = 'https://id.example/alice/';

describe('Pod-native SuperAgent promotion compliance (xpod#562)', () => {
  const servers: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((entry) => entry.close()));
  });

  async function startServer() {
    const broker = new HostSessionContinueBroker({ defaultWaitMs: 500 });
    const catalog = new InMemoryHostSessionCatalogStore();
    const dataPlane = new HostSessionDataPlane({
      catalog,
      router: new HostTransportRouter([new CloudBrokerRelayTransport({ broker, defaultWaitMs: 500 })]),
    });

    const authMiddleware = {
      process: async (req: any) => {
        req.auth = { type: 'solid', webId: ALICE_WEB_ID, authorizedPodUrl: ALICE_POD };
        return true;
      },
    } as unknown as AuthMiddleware;

    const apiServer = new ApiServer({
      host: '127.0.0.1',
      port: 0,
      authMiddleware,
    });
    registerHostSessionRoutes(apiServer, { dataPlane, broker });
    await apiServer.start();
    const addr = apiServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;
    servers.push({
      close: async () => {
        broker.close();
        await apiServer.stop();
      },
    });
    return { baseUrl, catalog };
  }

  it('does not register /superagents, /promote, or /demote server APIs (returns 404)', async () => {
    const { baseUrl } = await startServer();

    const listRes = await fetch(`${baseUrl}/api/host-sessions/superagents`);
    expect(listRes.status).toBe(404);

    const promoteRes = await fetch(`${baseUrl}/api/host-sessions/hs_1/promote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(promoteRes.status).toBe(404);

    const demoteRes = await fetch(`${baseUrl}/api/host-sessions/hs_1/demote`, {
      method: 'POST',
    });
    expect(demoteRes.status).toBe(404);
  });

  it('keeps GET /api/host-sessions pure Zero-Pod with zero Pod fetch calls', async () => {
    const { baseUrl, catalog } = await startServer();
    await catalog.upsertBatch(ALICE_WEB_ID, [{
      sessionKey: 'hs_zero_pod_1',
      ownerWebId: ALICE_WEB_ID,
      podUrl: ALICE_POD,
      harnessId: 'codex',
      harnessName: 'Codex',
      nativeSessionId: 'native-1',
      title: 'Zero Pod Session',
      deviceId: 'dev_mini',
      hostId: 'dev_mini',
      hostName: 'Mac mini',
      status: 'completed',
      sessionStatus: 'completed',
      resumable: true,
      canTakeover: true,
      canFork: true,
      messageCount: 2,
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T01:00:00.000Z',
      syncedAt: '2027-01-01T01:00:00.000Z',
      surfaceRole: 'worker',
      hideableAsWorker: true,
      source: 'host-harness',
    }]);

    const realFetch = globalThis.fetch;
    const podFetchSpy = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(ALICE_POD)) {
        throw new Error(`Unexpected Pod fetch during GET /api/host-sessions: ${url}`);
      }
      return realFetch(input, init);
    });
    vi.stubGlobal('fetch', podFetchSpy);
    try {
      const res = await realFetch(`${baseUrl}/api/host-sessions`);
      expect(res.status).toBe(200);
      const body = await res.json() as { storage: string; sessions: Array<{ sessionKey: string; superagent?: unknown }> };
      expect(body.storage).toBe('catalog');
      expect(body.sessions).toHaveLength(1);
      expect(body.sessions[0]!.sessionKey).toBe('hs_zero_pod_1');
      expect(body.sessions[0]!.superagent).toBeUndefined();
      expect(podFetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('builds real-CLI, bounded alignment envelopes without xpod obj or hardcoded linx-pod path', () => {
    const withRoadmap = buildPodAuthorityAlignmentEnvelope({
      podUrl: 'https://id.example/alice',
      webId: ALICE_WEB_ID,
      sessionKey: 'hs_1',
      harnessId: 'codex',
      nativeSessionId: 'native-1',
      deviceId: 'dev_mini',
      cwd: '/Users/alice/app',
      roadmapUrl: `${ALICE_POD}projects/custom/ROADMAP.md`,
    });

    expect(withRoadmap.prompt.length).toBeLessThanOrEqual(SUPERAGENT_ENVELOPE_MAX_CHARS);
    expect(withRoadmap.roadmapUrl).toBe(`${ALICE_POD}projects/custom/ROADMAP.md`);
    expect(withRoadmap.prompt).toContain('xpod auth status --json');
    expect(withRoadmap.prompt).toContain('agents/__secretary__/skills/capture/SKILL.md');
    expect(withRoadmap.prompt).toContain('agents/__secretary__/skills/wiki/SKILL.md');
    expect(withRoadmap.prompt).toContain('xpod list projects/');
    expect(withRoadmap.prompt).toContain('xpod get <path>');
    expect(withRoadmap.prompt).toContain('xpod head <path> --json');
    expect(withRoadmap.prompt).toContain('xpod put <path> --from <file> --if-match <etag>');
    expect(withRoadmap.prompt).toContain('xpod rdf sparql <query>');
    expect(withRoadmap.prompt).toContain('xpod task ...');
    expect(withRoadmap.prompt).not.toContain('xpod obj');
    expect(withRoadmap.prompt).not.toContain('projects/linx-pod/');
    expect(withRoadmap.prompt).not.toContain('pod_read_file');
    expect(withRoadmap.skillsChecksum).toBe(computeSuperAgentSkillsHash({
      authorityRoot: withRoadmap.authorityRoot,
      roadmapUrl: withRoadmap.roadmapUrl,
      agentsDocUrl: withRoadmap.agentsDocUrl,
      symphonySkillUrl: withRoadmap.symphonySkillUrl,
      xpodCliSkillUrl: withRoadmap.xpodCliSkillUrl,
      prompt: withRoadmap.prompt,
    }));

    const withoutRoadmap = buildPodAuthorityAlignmentEnvelope({
      podUrl: ALICE_POD,
      webId: ALICE_WEB_ID,
      sessionKey: 'hs_2',
      harnessId: 'claude-code',
      nativeSessionId: 'native-2',
      deviceId: 'dev_mini',
      roadmapUrl: 'https://other.example/evil/ROADMAP.md',
    });
    expect(withoutRoadmap.roadmapUrl).toBeUndefined();
    expect(withoutRoadmap.prompt).toContain('xpod list projects/');
    expect(withoutRoadmap.prompt).not.toContain('other.example');
    expect(withoutRoadmap.prompt).not.toContain('projects/linx-pod/');

    expect(validateSameOriginPodUrl(`${ALICE_POD}projects/a/ROADMAP.md`, ALICE_POD)).toBe(`${ALICE_POD}projects/a/ROADMAP.md`);
    expect(validateSameOriginPodUrl('https://other.example/a', ALICE_POD)).toBeUndefined();
    expect(validateSameOriginPodUrl('https://id.example/bob/ROADMAP.md', ALICE_POD)).toBeUndefined();
    expect(validateSameOriginPodUrl('https://user:pass@id.example/alice/ROADMAP.md', ALICE_POD)).toBeUndefined();
    expect(validateSameOriginPodUrl(`${ALICE_POD}projects/..%2fbob/ROADMAP.md`, ALICE_POD)).toBeUndefined();
    expect(validateSameOriginPodUrl(`${ALICE_POD}projects/..%5cbob/ROADMAP.md`, ALICE_POD)).toBeUndefined();
    expect(validateSameOriginPodUrl(`${ALICE_POD}projects/%252e%252e/ROADMAP.md`, ALICE_POD)).toBeUndefined();
    expect(validateSameOriginPodUrl(`${ALICE_POD}projects/%252f/ROADMAP.md`, ALICE_POD)).toBeUndefined();
    expect(validateSameOriginPodUrl(`${ALICE_POD}projects/a\x00b/ROADMAP.md`, ALICE_POD)).toBeUndefined();
    expect(validateSameOriginPodUrl(`${ALICE_POD}projects/a\nb/ROADMAP.md`, ALICE_POD)).toBeUndefined();
    expect(validateSameOriginPodUrl(`${ALICE_POD}projects/a\rb/ROADMAP.md`, ALICE_POD)).toBeUndefined();
    expect(validateSameOriginPodUrl(`${ALICE_POD}projects/a\x1bb/ROADMAP.md`, ALICE_POD)).toBeUndefined();
    expect(validateSameOriginPodUrl(`${ALICE_POD}projects/%ZZ/ROADMAP.md`, ALICE_POD)).toBeUndefined();
    expect(validateSameOriginPodUrl(`${ALICE_POD}projects/a/ROADMAP.md?token=leak`, ALICE_POD)).toBeUndefined();
    expect(validateSameOriginPodUrl(`${ALICE_POD}projects/a/ROADMAP.md#frag`, ALICE_POD)).toBeUndefined();
    expect(() => buildPodAuthorityAlignmentEnvelope({
      podUrl: ALICE_POD,
      webId: ALICE_WEB_ID,
      sessionKey: 'hs_bad_doc',
      harnessId: 'codex',
      nativeSessionId: 'native-1',
      deviceId: 'dev_mini',
      agentsDocUrl: 'https://other.example/AGENTS.md',
    })).toThrow(/Invalid agentsDocUrl/);

    expect(redactShortError('Bearer secret123 ?api_key=xyz')).toBe('Bearer [REDACTED] ?api_key=[REDACTED]');

    const notice = buildDemotionNotice({
      podUrl: ALICE_POD,
      sessionKey: 'hs_1',
      harnessId: 'codex',
      nativeSessionId: 'native-1',
      deviceId: 'dev_mini',
    });
    expect(notice).toContain('demoted');
    expect(notice).toContain('hs_1');
  });
});
