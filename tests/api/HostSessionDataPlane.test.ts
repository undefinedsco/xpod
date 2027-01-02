import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { HostSessionContinueBroker } from '../../src/api/service/HostSessionContinueBroker';
import { registerHostSessionRoutes } from '../../src/api/handlers/HostSessionSyncHandler';
import type { ApiServer, RouteHandler } from '../../src/api/ApiServer';
import {
  CloudBrokerRelayTransport,
  DirectHttpTransport,
  HostRpcDomainError,
  HostRpcUnreachableError,
  HostSessionDataPlane,
  HostTransportRouter,
  InMemoryHostSessionCatalogStore,
  RedisHostSessionCatalogStore,
  deriveHostSessionCatalogKey,
  redisCatalogEpochKey,
  redisCatalogKey,
  validateDirectHttpUrl,
  type HostRpcTarget,
  type HostRpcTransport,
  type HostSessionCatalogEntry,
  type HostSessionCatalogRedisClient,
} from '../../src/api/service/host-sessions';

const ALICE_WEB_ID = 'https://pod.example/alice/profile/card#me';
const ALICE_POD = 'https://pod.example/alice/';
const BOB_WEB_ID = 'https://pod.example/bob/profile/card#me';
const BOB_POD = 'https://pod.example/bob/';

function createMockRedis(): {
  client: HostSessionCatalogRedisClient;
  hashes: Map<string, Map<string, string>>;
  strings: Map<string, string>;
  ttls: Map<string, number>;
} {
  const hashes = new Map<string, Map<string, string>>();
  const strings = new Map<string, string>();
  const ttls = new Map<string, number>();
  const client: HostSessionCatalogRedisClient = {
    async hset(key, values) {
      let map = hashes.get(key);
      if (!map) {
        map = new Map();
        hashes.set(key, map);
      }
      for (const [k, v] of Object.entries(values)) {
        map.set(k, v);
      }
    },
    async hget(key, field) {
      return hashes.get(key)?.get(field) ?? null;
    },
    async hgetall(key) {
      const map = hashes.get(key);
      return map ? Object.fromEntries(map.entries()) : {};
    },
    async hdel(key, ...fields) {
      const map = hashes.get(key);
      if (!map) return 0;
      let deleted = 0;
      for (const field of fields) {
        if (map.delete(field)) deleted += 1;
      }
      return deleted;
    },
    async expire(key, seconds) {
      ttls.set(key, seconds);
    },
    async get(key) {
      return strings.get(key) ?? null;
    },
    async set(key, value, _ex, seconds, nx) {
      if (nx === 'NX' && strings.has(key)) {
        return null;
      }
      strings.set(key, value);
      ttls.set(key, seconds);
      return 'OK';
    },
  };
  return { client, hashes, strings, ttls };
}

function makeMockServer() {
  const routes = new Map<string, RouteHandler>();
  const server = {
    get: (path: string, handler: RouteHandler) => { routes.set(`GET ${path}`, handler); },
    post: (path: string, handler: RouteHandler) => { routes.set(`POST ${path}`, handler); },
  } as unknown as ApiServer;
  return { routes, server };
}

async function invokeRoute(
  handler: RouteHandler,
  options: {
    method: string;
    url: string;
    params?: Record<string, string>;
    body?: unknown;
    auth?: unknown;
    headers?: Record<string, string>;
  },
): Promise<{ status: number; json: any }> {
  const req = new EventEmitter() as any;
  req.method = options.method;
  req.url = options.url;
  req.headers = options.headers ?? {};
  req.auth = options.auth;
  req.resume = () => undefined;

  let output = '';
  const res = new EventEmitter() as any;
  res.writableEnded = false;
  res.destroyed = false;
  res.statusCode = 200;
  res.setHeader = () => undefined;
  res.end = (chunk?: string) => {
    if (chunk) output += chunk;
    res.writableEnded = true;
  };

  const done = handler(req, res, options.params ?? {});
  if (options.body !== undefined) {
    queueMicrotask(() => {
      req.emit('data', Buffer.from(JSON.stringify(options.body), 'utf8'));
      req.emit('end');
    });
  } else {
    queueMicrotask(() => req.emit('end'));
  }
  await done;
  return { status: res.statusCode, json: output ? JSON.parse(output) : undefined };
}

describe('Zero-Pod Host Sessions (orthogonal Data Plane ⊥ Network Transport)', () => {
  it('routes by ascending priority, falls through on unreachable errors, and never swallows domain errors', async () => {
    const order: string[] = [];
    const target: HostRpcTarget = {
      ownerWebId: ALICE_WEB_ID,
      podUrl: ALICE_POD,
      deviceId: 'dev_1',
      directUrl: 'https://lan.example.local:8443',
    };

    const publicResolver = async () => [ '93.184.216.34' ];
    const broker = new HostSessionContinueBroker({ defaultWaitMs: 2_000 });
    try {
      // DirectHttpTransport returns 503 -> falls through cleanly to CloudBrokerRelayTransport
      const directDown = new DirectHttpTransport({
        resolveAddresses: publicResolver,
        fetchImpl: async () => {
          order.push('direct-http:503');
          return new Response('unavailable', { status: 503 });
        },
      });
      const relay = new CloudBrokerRelayTransport({ broker, defaultWaitMs: 2_000 });
      const router = new HostTransportRouter([ relay, directDown ]);
      expect(router.listTransports().map((t) => t.id)).toEqual([ 'direct-http', 'cloud-broker-relay' ]);

      const waiter = broker.waitForNextJob({ deviceId: 'dev_1', ownerWebId: ALICE_WEB_ID, waitMs: 2_000 });
      const invokePromise = router.invoke(target, 'read_messages', {
        threadId: 'hs_1',
        threadIri: 'host-session://dev_1/codex/c1',
        chatIri: 'host-session://dev_1/codex',
        harnessId: 'codex',
        harnessName: 'Codex',
        nativeSessionId: 'c1',
        deviceId: 'dev_1',
        hostId: 'host_1',
        limit: 10,
      });

      const claimed = (await waiter)!;
      order.push(`broker:${claimed.op}`);
      expect(claimed.op).toBe('read_messages');
      await broker.completeJob({
        jobId: claimed.jobId,
        claimToken: claimed.claimToken,
        deviceId: 'dev_1',
        ownerWebId: ALICE_WEB_ID,
        outcome: {
          ok: true,
          messages: [ { key: 'm1', role: 'user', content: 'hi', createdAt: '2026-12-30T00:00:00.000Z' } ],
          nextCursor: null,
          hasMore: false,
        },
      });

      const routed = await invokePromise;
      expect(routed.transportId).toBe('cloud-broker-relay');
      expect(order).toEqual([ 'direct-http:503', 'broker:read_messages' ]);
      expect((routed.result as any).messages).toHaveLength(1);

      // Domain error (409 session_busy / 401 / 403) MUST NOT fall through!
      let fallbackCalled = false;
      const fallbackSpy: HostRpcTransport = {
        id: 'spy-fallback',
        priority: 99,
        canReach: async () => true,
        invoke: async () => {
          fallbackCalled = true;
          throw new HostRpcUnreachableError('must not be called');
        },
      };
      const directBusy = new DirectHttpTransport({
        resolveAddresses: publicResolver,
        fetchImpl: async () => new Response(JSON.stringify({ error: 'session_busy', message: 'busy' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        }),
      });
      const routerBusy = new HostTransportRouter([ directBusy, fallbackSpy ]);
      await expect(routerBusy.invoke(target, 'continue', { mode: 'resume' })).rejects.toBeInstanceOf(HostRpcDomainError);
      expect(fallbackCalled).toBe(false);

      const direct403 = new DirectHttpTransport({
        resolveAddresses: publicResolver,
        fetchImpl: async () => new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 }),
      });
      await expect(new HostTransportRouter([ direct403, fallbackSpy ]).invoke(target, 'read_messages', {})).rejects.toMatchObject({
        statusCode: 403,
        code: 'forbidden',
      });
      expect(fallbackCalled).toBe(false);

      // Unexpected programming errors (TypeError) MUST NOT be swallowed!
      const buggyInvoke: HostRpcTransport = {
        id: 'buggy-invoke',
        priority: 1,
        canReach: async () => true,
        invoke: async () => { throw new TypeError('cannot read property of undefined'); },
      };
      await expect(new HostTransportRouter([ buggyInvoke, fallbackSpy ]).invoke(target, 'read_messages', {})).rejects.toBeInstanceOf(TypeError);
      expect(fallbackCalled).toBe(false);

      const buggyCanReach: HostRpcTransport = {
        id: 'buggy-can-reach',
        priority: 1,
        canReach: async () => { throw new TypeError('bad canReach'); },
        invoke: async () => { throw new Error('unreachable'); },
      };
      await expect(new HostTransportRouter([ buggyCanReach, fallbackSpy ]).invoke(target, 'read_messages', {})).rejects.toBeInstanceOf(TypeError);
      expect(fallbackCalled).toBe(false);

      // Direct URL validation rejects non-http, embedded credentials, localhost, and non-public IP literals
      expect(validateDirectHttpUrl('https://host.example:8443/')).toBe('https://host.example:8443');
      expect(validateDirectHttpUrl('ftp://host.example/')).toBeUndefined();
      expect(validateDirectHttpUrl('https://user:pass@host.example/')).toBeUndefined();
      expect(validateDirectHttpUrl('http://localhost:3000/')).toBeUndefined();
      expect(validateDirectHttpUrl('http://127.0.0.1:3000/')).toBeUndefined();
      expect(validateDirectHttpUrl('http://169.254.169.254/latest/meta-data')).toBeUndefined();
      expect(validateDirectHttpUrl('http://10.96.0.1:8080/')).toBeUndefined();
      expect(validateDirectHttpUrl('http://[::1]:8080/')).toBeUndefined();
      expect(validateDirectHttpUrl('http://[::ffff:127.0.0.1]:8080/')).toBeUndefined();
    } finally {
      broker.close();
    }
  });

  it('maintains parity between InMemory and Redis catalog stores, enforces 7d TTL, and strips message bodies', async () => {
    const nowMs = Date.parse('2026-12-30T01:00:00.000Z');
    const inMem = new InMemoryHostSessionCatalogStore({ now: () => nowMs, maxPerOwner: 2, ttlMs: 60_000 });
    const mockRedis = createMockRedis();
    const redisStore = new RedisHostSessionCatalogStore({ client: mockRedis.client });

    const baseEntry = (nativeSessionId: string, updatedAt: string): HostSessionCatalogEntry & { messages?: unknown } => ({
      sessionKey: deriveHostSessionCatalogKey('dev_1', 'codex', nativeSessionId),
      ownerWebId: ALICE_WEB_ID,
      podUrl: ALICE_POD,
      harnessId: 'codex',
      harnessName: 'Codex',
      nativeSessionId,
      title: `Session ${nativeSessionId}`,
      deviceId: 'dev_1',
      hostId: 'host_1',
      hostName: 'Mac mini',
      status: 'completed',
      sessionStatus: 'completed',
      resumable: true,
      canTakeover: true,
      canFork: true,
      messageCount: 12,
      lastMessagePreview: 'preview',
      createdAt: '2026-12-30T00:00:00.000Z',
      updatedAt,
      syncedAt: '2026-12-30T01:00:00.000Z',
      surfaceRole: 'worker',
      hideableAsWorker: true,
      source: 'host-harness',
      directUrl: 'https://user:pass@bad.example/',
      messages: [ { key: 'secret', role: 'user', content: 'MUST BE STRIPPED' } ],
    });

    const e1 = baseEntry('s1', '2026-12-30T00:10:00.000Z');
    const e2 = baseEntry('s2', '2026-12-30T00:20:00.000Z');
    await inMem.upsertBatch(ALICE_WEB_ID, [ e1, e2 ]);
    await redisStore.upsertBatch(ALICE_WEB_ID, [ e1, e2 ]);

    const memList = await inMem.list(ALICE_WEB_ID);
    const redisList = await redisStore.list(ALICE_WEB_ID);
    expect(memList.map((e) => e.nativeSessionId)).toEqual([ 's2', 's1' ]);
    expect(redisList.map((e) => e.nativeSessionId)).toEqual([ 's2', 's1' ]);
    expect((memList[0] as any).messages).toBeUndefined();
    expect((redisList[0] as any).messages).toBeUndefined();
    expect(memList[0]!.directUrl).toBeUndefined();
    expect(redisList[0]!.directUrl).toBeUndefined();

    // Redis TTL set to 7 days and raw JSON contains zero message bodies
    const key = redisCatalogKey(ALICE_WEB_ID);
    expect(mockRedis.ttls.get(key)).toBe(7 * 24 * 60 * 60);
    const rawValues = [ ...mockRedis.hashes.get(key)!.values() ].join('\n');
    expect(rawValues).not.toContain('MUST BE STRIPPED');

    // Cross-owner isolation
    expect(await inMem.list(BOB_WEB_ID)).toEqual([]);
    expect(await redisStore.get(BOB_WEB_ID, e1.sessionKey)).toBeUndefined();

    // Bounded eviction on maxPerOwner = 2
    await inMem.upsertBatch(ALICE_WEB_ID, [ baseEntry('s3', '2026-12-30T00:30:00.000Z') ]);
    expect((await inMem.list(ALICE_WEB_ID)).map((e) => e.nativeSessionId)).toEqual([ 's3', 's2' ]);

    // Stable catalog epoch across reads/upserts; changes after Redis flush/eviction; errors are non-fatal
    const epochKey = redisCatalogEpochKey();
    const epoch1 = await redisStore.getCatalogEpoch();
    const epoch2 = await redisStore.getCatalogEpoch();
    expect(epoch1.length).toBeGreaterThan(0);
    expect(epoch2).toBe(epoch1);
    expect(mockRedis.ttls.get(epochKey)).toBe(7 * 24 * 60 * 60);

    mockRedis.ttls.delete(epochKey);
    await redisStore.upsertBatch(ALICE_WEB_ID, [ e1 ]);
    expect(mockRedis.ttls.get(epochKey)).toBe(7 * 24 * 60 * 60);
    expect(await redisStore.getCatalogEpoch()).toBe(epoch1);

    mockRedis.strings.clear();
    mockRedis.hashes.clear();
    const epochAfterFlush = await redisStore.getCatalogEpoch();
    expect(epochAfterFlush.length).toBeGreaterThan(0);
    expect(epochAfterFlush).not.toBe(epoch1);

    const failingRedis = createMockRedis();
    failingRedis.client.get = async () => { throw new Error('redis down'); };
    failingRedis.client.set = async () => { throw new Error('redis down'); };
    const resilientStore = new RedisHostSessionCatalogStore({ client: failingRedis.client });
    expect(await resilientStore.getCatalogEpoch()).toBe('');
    await expect(resilientStore.upsertBatch(ALICE_WEB_ID, [ e1 ])).resolves.toBeUndefined();
  });

  it('blocks SSRF targets (IMDS, loopback, RFC1918, IPv6, IPv4-mapped, private DNS) with zero outbound requests', async () => {
    let fetchCalls = 0;
    const direct = new DirectHttpTransport({
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response('{}', { status: 200 });
      },
      resolveAddresses: async (hostname) => {
        if (hostname === 'rebind-private.example') return [ '10.0.0.5' ];
        if (hostname === 'rebind-mixed.example') return [ '93.184.216.34', '169.254.169.254' ];
        if (hostname === 'rebind-v6.example') return [ '::ffff:127.0.0.1' ];
        return [ '93.184.216.34' ];
      },
    });

    const blockedUrls = [
      'http://169.254.169.254/latest/meta-data/',
      'http://127.0.0.1:3000/',
      'http://10.96.0.1:443/',
      'http://[::1]:8080/',
      'http://[::ffff:127.0.0.1]:8080/',
      'http://localhost:3000/',
      'https://rebind-private.example:8443/',
      'https://rebind-mixed.example:8443/',
      'https://rebind-v6.example:8443/',
    ];

    for (const directUrl of blockedUrls) {
      const target: HostRpcTarget = {
        ownerWebId: ALICE_WEB_ID,
        podUrl: ALICE_POD,
        deviceId: 'dev_1',
        directUrl,
      };
      expect(await direct.canReach(target), directUrl).toBe(false);
      await expect(direct.invoke(target, 'read_messages', {}), directUrl).rejects.toBeInstanceOf(HostRpcUnreachableError);
    }
    expect(fetchCalls).toBe(0);
  });

  it('serves sync, list, readMessages, and continue through HTTP routes with zero Pod RDF writes', async () => {
    const broker = new HostSessionContinueBroker({ defaultWaitMs: 2_000 });
    const catalog = new InMemoryHostSessionCatalogStore();
    const router = new HostTransportRouter([
      new DirectHttpTransport(),
      new CloudBrokerRelayTransport({ broker, defaultWaitMs: 500 }),
    ]);
    const dataPlane = new HostSessionDataPlane({
      catalog,
      router,
      defaultReadTimeoutMs: 1_500,
      defaultContinueTimeoutMs: 1_500,
      now: () => new Date('2026-12-30T02:00:00.000Z'),
    });

    // Poisoned legacy service proves zero Pod RDF writes occur!
    const poisonedLegacyService = {
      syncBatch: async () => { throw new Error('Legacy Pod syncBatch must NOT be called'); },
      listSessions: async () => { throw new Error('Legacy Pod listSessions must NOT be called'); },
    } as any;

    const legacyContinueCalls: string[] = [];
    const mockLegacyContinueService = {
      continueSession: async (_context: unknown, threadId: string) => {
        legacyContinueCalls.push(threadId);
        return {
          statusCode: 200,
          payload: { status: 'continued', source: 'legacy-pod', threadId },
        };
      },
    } as any;

    const { routes, server } = makeMockServer();
    registerHostSessionRoutes(server, {
      service: poisonedLegacyService,
      continueService: mockLegacyContinueService,
      dataPlane,
      broker,
    });

    const aliceAuth = { type: 'solid' as const, webId: ALICE_WEB_ID, requestedPodUrl: ALICE_POD };
    const bobAuth = { type: 'solid' as const, webId: BOB_WEB_ID, requestedPodUrl: BOB_POD };

    try {
      // 1. POST /api/host-sessions/sync -> catalog only, zero Pod writes
      const syncRes = await invokeRoute(routes.get('POST /api/host-sessions/sync')!, {
        method: 'POST',
        url: '/api/host-sessions/sync',
        auth: aliceAuth,
        headers: { 'x-xpod-pod-url': ALICE_POD },
        body: {
          hostId: 'host_mac',
          hostName: 'Mac mini',
          deviceId: 'dev_mac',
          syncedAt: '2026-12-30T01:00:00.000Z',
          sessions: [
            {
              harnessId: 'claude-code',
              harnessName: 'Claude Code',
              nativeSessionId: 'cc-zero-1',
              title: 'Zero-Pod session',
              status: 'completed',
              resumable: true,
              messageCount: 3,
              updatedAt: '2026-12-30T01:00:00.000Z',
              messages: [ { key: 'm1', role: 'user', content: 'SHOULD NOT ENTER CATALOG' } ],
            },
          ],
        },
      });
      expect(syncRes.status).toBe(200);
      expect(syncRes.json.storage).toBe('catalog');
      expect(syncRes.json.podWrites).toBe(0);
      const sessionKey = syncRes.json.items[0].sessionKey;

      // 2. GET /api/host-sessions -> fast catalog JSON with deviceOnline=false while offline
      const offlineList = await invokeRoute(routes.get('GET /api/host-sessions')!, {
        method: 'GET',
        url: '/api/host-sessions',
        auth: aliceAuth,
        headers: { 'x-xpod-pod-url': ALICE_POD },
      });
      expect(offlineList.status).toBe(200);
      expect(offlineList.json.storage).toBe('catalog');
      expect(offlineList.json.sessions).toHaveLength(1);
      expect(offlineList.json.sessions[0].deviceOnline).toBe(false);
      expect(offlineList.json.sessions[0].messages).toBeUndefined();

      // 3. Cross-owner isolation -> 404
      const bobRead = await invokeRoute(routes.get('GET /api/host-sessions/:sessionKey/messages')!, {
        method: 'GET',
        url: `/api/host-sessions/${sessionKey}/messages`,
        params: { sessionKey },
        auth: bobAuth,
      });
      expect(bobRead.status).toBe(404);
      expect(bobRead.json.error).toBe('session_not_found');

      // 4. Host offline -> 503 { error: 'device_offline' }
      const offlinePlane = new HostSessionDataPlane({
        catalog,
        router: new HostTransportRouter([
          new CloudBrokerRelayTransport({ broker, defaultWaitMs: 30 }),
        ]),
        defaultReadTimeoutMs: 30,
      });
      const offlineRead = await offlinePlane.readMessages({ auth: aliceAuth, podUrl: ALICE_POD }, sessionKey);
      expect(offlineRead.statusCode).toBe(503);
      expect(offlineRead.payload.error).toBe('device_offline');

      // 5. Host online via broker long-poll -> streams redacted page with transportId
      const readWaiter = broker.waitForNextJob({ deviceId: 'dev_mac', ownerWebId: ALICE_WEB_ID, waitMs: 2_000 });
      const readPromise = invokeRoute(routes.get('GET /api/host-sessions/:sessionKey/messages')!, {
        method: 'GET',
        url: `/api/host-sessions/${sessionKey}/messages?after=m1&limit=2`,
        params: { sessionKey },
        auth: aliceAuth,
      });
      const readJob = (await readWaiter)!;
      expect(readJob.op).toBe('read_messages');
      expect((readJob.request as any).afterCursor).toBe('m1');
      expect((readJob.request as any).limit).toBe(2);

      const completeRes = await invokeRoute(routes.get('POST /api/host-sessions/device/jobs/:jobId/complete')!, {
        method: 'POST',
        url: `/api/host-sessions/device/jobs/${readJob.jobId}/complete`,
        params: { jobId: readJob.jobId },
        auth: aliceAuth,
        body: {
          deviceId: 'dev_mac',
          claimToken: readJob.claimToken,
          outcome: {
            ok: true,
            messages: [
              { key: 'm2', role: 'assistant', content: 'Answer with Bearer secret_12345', createdAt: '2026-12-30T01:00:01.000Z' },
            ],
            nextCursor: 'm2',
            hasMore: true,
          },
        },
      });
      expect(completeRes.status).toBe(200);

      const readRes = await readPromise;
      expect(readRes.status).toBe(200);
      expect(readRes.json.transportId).toBe('cloud-broker-relay');
      expect(readRes.json.deviceOnline).toBe(true);
      expect(readRes.json.hasMore).toBe(true);
      expect(readRes.json.nextCursor).toBe('m2');
      expect(readRes.json.messages[0].content).toBe('Answer with Bearer [REDACTED]');

      // 6. Legacy continue via dataPlane -> still works with transportId
      const contWaiter = broker.waitForNextJob({ deviceId: 'dev_mac', ownerWebId: ALICE_WEB_ID, waitMs: 2_000 });
      const contPromise = invokeRoute(routes.get('POST /api/host-sessions/:threadId/continue')!, {
        method: 'POST',
        url: `/api/host-sessions/${sessionKey}/continue`,
        params: { threadId: sessionKey },
        auth: aliceAuth,
        body: { prompt: 'Next step', mode: 'resume' },
      });
      const contJob = (await contWaiter)!;
      expect(contJob.op).toBe('continue');
      await broker.completeJob({
        jobId: contJob.jobId,
        claimToken: contJob.claimToken,
        deviceId: 'dev_mac',
        ownerWebId: ALICE_WEB_ID,
        outcome: { ok: true, replyText: 'Continued ok', newNativeSessionId: 'cc-zero-1' },
      });
      const contRes = await contPromise;
      expect(contRes.status).toBe(200);
      expect(contRes.json.replyText).toBe('Continued ok');
      expect(contRes.json.transportId).toBe('cloud-broker-relay');
      expect(legacyContinueCalls).toEqual([]);

      // 7. Fork via dataPlane registers a new forked catalog entry and preserves #510 response fields
      const forkWaiter = broker.waitForNextJob({ deviceId: 'dev_mac', ownerWebId: ALICE_WEB_ID, waitMs: 2_000 });
      const forkPromise = invokeRoute(routes.get('POST /api/host-sessions/:threadId/continue')!, {
        method: 'POST',
        url: `/api/host-sessions/${sessionKey}/continue`,
        params: { threadId: sessionKey },
        auth: aliceAuth,
        body: { prompt: 'Branch off', mode: 'fork' },
      });
      const forkJob = (await forkWaiter)!;
      expect(forkJob.op).toBe('continue');
      expect((forkJob.request as any).mode).toBe('fork');
      await broker.completeJob({
        jobId: forkJob.jobId,
        claimToken: forkJob.claimToken,
        deviceId: 'dev_mac',
        ownerWebId: ALICE_WEB_ID,
        outcome: { ok: true, replyText: 'Forked answer', newNativeSessionId: 'cc-fork-99' },
      });
      const forkRes = await forkPromise;
      expect(forkRes.status).toBe(200);
      expect(forkRes.json.mode).toBe('fork');
      expect(forkRes.json.sourceThreadId).toBe(sessionKey);
      expect(forkRes.json.sourceThreadIri).toBe('host-session://dev_mac/claude-code/cc-zero-1');
      expect(forkRes.json.forkedThreadId).toMatch(/^hs_fork_/u);
      expect(forkRes.json.forkedThreadIri).toContain(forkRes.json.forkedThreadId);
      expect(forkRes.json.threadId).toBe(forkRes.json.forkedThreadId);
      expect(forkRes.json.threadIri).toBe(forkRes.json.forkedThreadIri);
      expect(forkRes.json.newNativeSessionId).toBe('cc-fork-99');
      expect(forkRes.json.nativeSessionId).toBe('cc-fork-99');

      const afterForkEntry = await catalog.get(ALICE_WEB_ID, forkRes.json.forkedThreadId);
      expect(afterForkEntry).toBeDefined();
      expect(afterForkEntry?.title).toBe('[分支] Zero-Pod session');
      expect(afterForkEntry?.forkedFromThreadIri).toBe('host-session://dev_mac/claude-code/cc-zero-1');
      expect(afterForkEntry?.forkedFromNativeSessionId).toBe('cc-zero-1');
      expect(afterForkEntry?.nativeSessionId).toBe('cc-fork-99');
      expect(legacyContinueCalls).toEqual([]);

      // 8. Unknown-in-catalog legacy Pod-backed thread falls back cleanly to legacy continueService
      const legacyRes = await invokeRoute(routes.get('POST /api/host-sessions/:threadId/continue')!, {
        method: 'POST',
        url: '/api/host-sessions/hs_legacy_pod_thread/continue',
        params: { threadId: 'hs_legacy_pod_thread' },
        auth: aliceAuth,
        body: { prompt: 'Legacy follow-up', mode: 'resume' },
      });
      expect(legacyRes.status).toBe(200);
      expect(legacyRes.json.source).toBe('legacy-pod');
      expect(legacyContinueCalls).toEqual([ 'hs_legacy_pod_thread' ]);
    } finally {
      broker.close();
    }
  });

  it('forwards active Claude resume to the host (canQueueUntilIdle) and answers 202 with a pollable job instead of holding the request', async () => {
    const broker = new HostSessionContinueBroker({ defaultWaitMs: 50 });
    const catalog = new InMemoryHostSessionCatalogStore();
    const router = new HostTransportRouter([
      new CloudBrokerRelayTransport({ broker, defaultWaitMs: 50 }),
    ]);
    const dataPlane = new HostSessionDataPlane({
      catalog,
      router,
      defaultContinueTimeoutMs: 50,
      now: () => new Date('2026-12-30T02:00:00.000Z'),
    });
    const { routes, server } = makeMockServer();
    registerHostSessionRoutes(server, { dataPlane, broker });
    const aliceAuth = { type: 'solid' as const, webId: ALICE_WEB_ID, requestedPodUrl: ALICE_POD };

    try {
      const syncRes = await invokeRoute(routes.get('POST /api/host-sessions/sync')!, {
        method: 'POST',
        url: '/api/host-sessions/sync',
        auth: aliceAuth,
        headers: { 'x-xpod-pod-url': ALICE_POD },
        body: {
          hostId: 'host_mac',
          hostName: 'Mac mini',
          deviceId: 'dev_cq',
          syncedAt: '2026-12-30T02:00:00.000Z',
          sessions: [{
            harnessId: 'claude-code',
            harnessName: 'Claude Code',
            nativeSessionId: 'cc-queue-idle-1',
            title: 'Active Claude session',
            status: 'active',
            resumable: true,
            canQueueUntilIdle: true,
            updatedAt: '2026-12-30T02:00:00.000Z',
            messageCount: 1,
          }],
        },
      });
      expect(syncRes.status).toBe(200);
      const claudeKey = syncRes.json.items[0].sessionKey;

      const res = await invokeRoute(routes.get('POST /api/host-sessions/:threadId/continue')!, {
        method: 'POST',
        url: `/api/host-sessions/${claudeKey}/continue`,
        params: { threadId: claudeKey },
        auth: aliceAuth,
        body: { prompt: 'from phone', mode: 'resume' },
      });
      expect(res.status).toBe(202);
      expect(res.json.status).toBe('queued');
      expect(res.json.pollPath).toContain('/api/host-sessions/jobs/');

      // The job survives past the wait window and is still claimable by the host.
      const job = await broker.waitForNextJob({ deviceId: 'dev_cq', ownerWebId: ALICE_WEB_ID, waitMs: 500 });
      expect(job?.op).toBe('continue');
    } finally {
      broker.close();
    }
  });

  it('short-circuits idle non-resumable Claude Remote Control sessions to 409 session_busy on resume while keeping fork', async () => {
    const broker = new HostSessionContinueBroker({ defaultWaitMs: 50 });
    const catalog = new InMemoryHostSessionCatalogStore();
    const router = new HostTransportRouter([
      new CloudBrokerRelayTransport({ broker, defaultWaitMs: 50 }),
    ]);
    const dataPlane = new HostSessionDataPlane({
      catalog,
      router,
      defaultContinueTimeoutMs: 50,
      now: () => new Date('2026-12-30T02:00:00.000Z'),
    });
    const { routes, server } = makeMockServer();
    registerHostSessionRoutes(server, { dataPlane, broker });
    const aliceAuth = { type: 'solid' as const, webId: ALICE_WEB_ID, requestedPodUrl: ALICE_POD };

    try {
      const syncRes = await invokeRoute(routes.get('POST /api/host-sessions/sync')!, {
        method: 'POST',
        url: '/api/host-sessions/sync',
        auth: aliceAuth,
        headers: { 'x-xpod-pod-url': ALICE_POD },
        body: {
          hostId: 'host_mac',
          hostName: 'Mac mini',
          deviceId: 'dev_rc_block',
          syncedAt: '2026-12-30T02:00:00.000Z',
          sessions: [{
            harnessId: 'claude-code',
            harnessName: 'Claude Code',
            nativeSessionId: 'cc-rc-idle-1',
            title: 'Idle Remote Control Claude session',
            status: 'completed',
            resumable: false,
            canTakeover: false,
            canFork: true,
            updatedAt: '2026-12-29T00:00:00.000Z',
            messageCount: 2,
          }],
        },
      });
      expect(syncRes.status).toBe(200);
      const rcKey = syncRes.json.items[0].sessionKey;

      const resumeRes = await invokeRoute(routes.get('POST /api/host-sessions/:threadId/continue')!, {
        method: 'POST',
        url: `/api/host-sessions/${rcKey}/continue`,
        params: { threadId: rcKey },
        auth: aliceAuth,
        body: { prompt: 'should not dispatch', mode: 'resume' },
      });
      expect(resumeRes.status).toBe(409);
      expect(resumeRes.json.error).toBe('session_busy');
      expect(resumeRes.json.capabilities?.canTakeover).toBe(false);
      expect(resumeRes.json.capabilities?.canFork).toBe(true);
      expect(resumeRes.json.message).toContain('Remote Control');

      const noJob = await broker.waitForNextJob({ deviceId: 'dev_rc_block', ownerWebId: ALICE_WEB_ID, waitMs: 50 });
      expect(noJob).toBeNull();

      const forkRes = await invokeRoute(routes.get('POST /api/host-sessions/:threadId/continue')!, {
        method: 'POST',
        url: `/api/host-sessions/${rcKey}/continue`,
        params: { threadId: rcKey },
        auth: aliceAuth,
        body: { prompt: 'fork branch', mode: 'fork' },
      });
      expect(forkRes.status).toBe(202);
      const forkJob = await broker.waitForNextJob({ deviceId: 'dev_rc_block', ownerWebId: ALICE_WEB_ID, waitMs: 200 });
      expect(forkJob?.op).toBe('continue');
    } finally {
      broker.close();
    }
  });

  it('forwards active resume when canContinueWhileActive is true and returns HTTP 200 delivery=queued, while keeping 409 when false', async () => {
    const broker = new HostSessionContinueBroker({ defaultWaitMs: 2_000 });
    const catalog = new InMemoryHostSessionCatalogStore();
    const router = new HostTransportRouter([
      new CloudBrokerRelayTransport({ broker, defaultWaitMs: 2_000 }),
    ]);
    const dataPlane = new HostSessionDataPlane({
      catalog,
      router,
      defaultContinueTimeoutMs: 2_000,
      now: () => new Date('2026-12-30T02:00:00.000Z'),
    });
    const { routes, server } = makeMockServer();
    registerHostSessionRoutes(server, { dataPlane, broker });
    const aliceAuth = { type: 'solid' as const, webId: ALICE_WEB_ID, requestedPodUrl: ALICE_POD };

    try {
      const syncRes = await invokeRoute(routes.get('POST /api/host-sessions/sync')!, {
        method: 'POST',
        url: '/api/host-sessions/sync',
        auth: aliceAuth,
        headers: { 'x-xpod-pod-url': ALICE_POD },
        body: {
          hostId: 'host_mac',
          hostName: 'Mac mini',
          deviceId: 'dev_q',
          syncedAt: '2026-12-30T02:00:00.000Z',
          sessions: [
            {
              harnessId: 'codex',
              harnessName: 'Codex',
              nativeSessionId: 'cx-active-queue-1',
              title: 'Active Codex session',
              status: 'active',
              resumable: true,
              canContinueWhileActive: true,
              updatedAt: '2026-12-30T02:00:00.000Z',
              messageCount: 1,
            },
            {
              harnessId: 'pi',
              harnessName: 'Pi',
              nativeSessionId: 'pi-active-busy-1',
              title: 'Active Pi session',
              status: 'active',
              resumable: true,
              canContinueWhileActive: false,
              updatedAt: '2026-12-30T02:00:00.000Z',
              messageCount: 1,
            },
          ],
        },
      });
      expect(syncRes.status).toBe(200);
      const codexKey = syncRes.json.items.find((i: any) => i.harnessId === 'codex').sessionKey;
      const claudeKey = syncRes.json.items.find((i: any) => i.harnessId === 'pi').sessionKey;

      // Active session whose adapter declares neither canContinueWhileActive nor canQueueUntilIdle still short-circuits to 409 session_busy
      const busyRes = await invokeRoute(routes.get('POST /api/host-sessions/:threadId/continue')!, {
        method: 'POST',
        url: `/api/host-sessions/${claudeKey}/continue`,
        params: { threadId: claudeKey },
        auth: aliceAuth,
        body: { prompt: 'Should be busy', mode: 'resume' },
      });
      expect(busyRes.status).toBe(409);
      expect(busyRes.json.error).toBe('session_busy');
      expect(busyRes.json.capabilities.canContinueWhileActive).toBe(false);

      // Active Codex session forwards continue RPC and returns HTTP 200 delivery: 'queued'
      const waiter = broker.waitForNextJob({ deviceId: 'dev_q', ownerWebId: ALICE_WEB_ID, waitMs: 2_000 });
      const queuePromise = invokeRoute(routes.get('POST /api/host-sessions/:threadId/continue')!, {
        method: 'POST',
        url: `/api/host-sessions/${codexKey}/continue`,
        params: { threadId: codexKey },
        auth: aliceAuth,
        body: { prompt: 'Queued follow-up', mode: 'resume' },
      });
      const job = (await waiter)!;
      expect(job.op).toBe('continue');

      const completeRes = await invokeRoute(routes.get('POST /api/host-sessions/device/jobs/:jobId/complete')!, {
        method: 'POST',
        url: `/api/host-sessions/device/jobs/${job.jobId}/complete`,
        params: { jobId: job.jobId },
        auth: aliceAuth,
        body: {
          deviceId: 'dev_q',
          claimToken: job.claimToken,
          outcome: {
            ok: true,
            replyText: '',
            newNativeSessionId: 'cx-active-queue-1',
            queued: true,
            queuedMessageId: 'msg-q-123',
          },
        },
      });
      expect(completeRes.status).toBe(200);

      const queueRes = await queuePromise;
      expect(queueRes.status).toBe(200);
      expect(queueRes.json).toEqual({
        ok: true,
        delivery: 'queued',
        queued: true,
        queuedMessageId: 'msg-q-123',
        replyText: '',
        sessionKey: codexKey,
        nativeSessionId: 'cx-active-queue-1',
        mode: 'resume',
        transportId: 'cloud-broker-relay',
      });

      // Host returning session_busy with canContinueWhileActive=false preserves the flag through HostSessionSyncHandler
      const busyWaiter = broker.waitForNextJob({ deviceId: 'dev_q', ownerWebId: ALICE_WEB_ID, waitMs: 2_000 });
      const daemonDownPromise = invokeRoute(routes.get('POST /api/host-sessions/:threadId/continue')!, {
        method: 'POST',
        url: `/api/host-sessions/${codexKey}/continue`,
        params: { threadId: codexKey },
        auth: aliceAuth,
        body: { prompt: 'Daemon stopped', mode: 'resume' },
      });
      const busyJob = (await busyWaiter)!;
      await invokeRoute(routes.get('POST /api/host-sessions/device/jobs/:jobId/complete')!, {
        method: 'POST',
        url: `/api/host-sessions/device/jobs/${busyJob.jobId}/complete`,
        params: { jobId: busyJob.jobId },
        auth: aliceAuth,
        body: {
          deviceId: 'dev_q',
          claimToken: busyJob.claimToken,
          outcome: {
            ok: false,
            code: 'session_busy',
            sessionStatus: 'active',
            suggestion: 'fork_or_wait',
            capabilities: { canTakeover: true, canFork: true, canContinueWhileActive: false },
            message: 'daemon stopped',
          },
        },
      });
      const daemonDownRes = await daemonDownPromise;
      expect(daemonDownRes.status).toBe(409);
      expect(daemonDownRes.json.error).toBe('session_busy');
      expect(daemonDownRes.json.capabilities).toEqual({
        canTakeover: true,
        canFork: true,
        canContinueWhileActive: false,
      });
    } finally {
      broker.close();
    }
  });

  it('aggregates synced harnesses[].models per owner/device on GET /api/host-sessions and validates/forwards model on /continue', async () => {
    const catalog = new InMemoryHostSessionCatalogStore();
    const broker = new HostSessionContinueBroker({ defaultWaitMs: 5_000 });
    try {
      const router = new HostTransportRouter([
        new CloudBrokerRelayTransport({ broker, defaultWaitMs: 5_000 }),
      ]);
      const dataPlane = new HostSessionDataPlane({ catalog, router });
      const { server, routes } = makeMockServer();
      registerHostSessionRoutes(server, { dataPlane, broker });
      const aliceAuth = { type: 'solid' as const, webId: ALICE_WEB_ID, requestedPodUrl: ALICE_POD };
      const bobAuth = { type: 'solid' as const, webId: BOB_WEB_ID, requestedPodUrl: 'https://pods.example/bob/' };

      const syncRes = await invokeRoute(routes.get('POST /api/host-sessions/sync')!, {
        method: 'POST',
        url: '/api/host-sessions/sync',
        auth: aliceAuth,
        headers: { 'x-xpod-pod-url': ALICE_POD },
        body: {
          hostId: 'mac-mini',
          deviceId: 'dev_agy_1',
          harnesses: [
            {
              harnessId: 'antigravity',
              harnessName: 'Antigravity',
              supportsCreate: true,
              models: [
                { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
                { id: '--injected', name: 'Should Be Dropped' },
              ],
            },
          ],
          sessions: [
            {
              harnessId: 'antigravity',
              harnessName: 'Antigravity',
              nativeSessionId: 'agy-cli-model-1',
              title: 'Model forwarding test',
              sourcePath: '/Users/alice/.gemini/antigravity-cli/brain/agy-cli-model-1/.system_generated/logs/transcript.jsonl',
              status: 'completed',
              resumable: true,
              canTakeover: true,
              canFork: true,
              messageCount: 1,
              updatedAt: '2026-12-26T00:00:00.000Z',
            },
          ],
        },
      });
      expect(syncRes.status).toBe(200);
      const sessionKey = syncRes.json.items[0].sessionKey;

      // Alice sees merged models for dev_agy_1 (and invalid model IDs were stripped).
      const listAlice = await invokeRoute(routes.get('GET /api/host-sessions')!, {
        method: 'GET',
        url: '/api/host-sessions?device=dev_agy_1',
        auth: aliceAuth,
        headers: { 'x-xpod-pod-url': ALICE_POD },
      });
      expect(listAlice.status).toBe(200);
      expect(listAlice.json.harnesses).toEqual(expect.arrayContaining([
        {
          harnessId: 'antigravity',
          harnessName: 'Antigravity',
          supportsCreate: true,
          models: [{ id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' }],
        },
      ]));

      // Bob is strictly isolated and does not see Alice's discovered models.
      const listBob = await invokeRoute(routes.get('GET /api/host-sessions')!, {
        method: 'GET',
        url: '/api/host-sessions',
        auth: bobAuth,
      });
      expect(listBob.status).toBe(200);
      const bobAgy = listBob.json.harnesses.find((h: any) => h.harnessId === 'antigravity');
      expect(bobAgy?.models).toBeUndefined();

      // Invalid model on /continue returns 400 invalid_request.
      const badModel = await invokeRoute(routes.get('POST /api/host-sessions/:threadId/continue')!, {
        method: 'POST',
        url: `/api/host-sessions/${sessionKey}/continue`,
        params: { threadId: sessionKey },
        auth: aliceAuth,
        body: { prompt: 'hi', mode: 'resume', model: '--dangerously-skip-permissions' },
      });
      expect(badModel.status).toBe(400);
      expect(badModel.json.error).toBe('invalid_request');

      // Valid model on /continue is forwarded to the broker RPC request payload.
      const waiter = broker.waitForNextJob({ deviceId: 'dev_agy_1', ownerWebId: ALICE_WEB_ID, waitMs: 2_000 });
      const contPromise = invokeRoute(routes.get('POST /api/host-sessions/:threadId/continue')!, {
        method: 'POST',
        url: `/api/host-sessions/${sessionKey}/continue`,
        params: { threadId: sessionKey },
        auth: aliceAuth,
        body: { prompt: 'Reply ORCH_T2', mode: 'resume', model: 'gemini-pro-orchestrator-neon' },
      });
      const job = (await waiter)!;
      expect((job.request as any).model).toBe('gemini-pro-orchestrator-neon');

      await invokeRoute(routes.get('POST /api/host-sessions/device/jobs/:jobId/complete')!, {
        method: 'POST',
        url: `/api/host-sessions/device/jobs/${job.jobId}/complete`,
        params: { jobId: job.jobId },
        auth: aliceAuth,
        body: {
          deviceId: 'dev_agy_1',
          claimToken: job.claimToken,
          outcome: { ok: true, replyText: 'ORCH_T2', model: 'gemini-pro-orchestrator-neon' },
        },
      });
      const contRes = await contPromise;
      expect(contRes.status).toBe(200);
      expect(contRes.json.replyText).toBe('ORCH_T2');
      expect(contRes.json.model).toBe('gemini-pro-orchestrator-neon');
    } finally {
      broker.close();
    }
  });

  it('sanitizes and forwards optional message activities on GET /api/host-sessions/:sessionKey/messages without bloating syncCatalog', async () => {
    const catalog = new InMemoryHostSessionCatalogStore();
    const broker = new HostSessionContinueBroker({ defaultWaitMs: 5_000 });
    try {
      const router = new HostTransportRouter([
        new CloudBrokerRelayTransport({ broker, defaultWaitMs: 5_000 }),
      ]);
      const dataPlane = new HostSessionDataPlane({ catalog, router });
      const { server, routes } = makeMockServer();
      registerHostSessionRoutes(server, { dataPlane, broker });
      const aliceAuth = { type: 'solid' as const, webId: ALICE_WEB_ID, requestedPodUrl: ALICE_POD };

      const syncRes = await invokeRoute(routes.get('POST /api/host-sessions/sync')!, {
        method: 'POST',
        url: '/api/host-sessions/sync',
        auth: aliceAuth,
        headers: { 'x-xpod-pod-url': ALICE_POD },
        body: {
          hostId: 'host_act',
          hostName: 'MacBook',
          deviceId: 'dev_act_1',
          sessions: [{
            harnessId: 'claude-code',
            harnessName: 'Claude Code',
            nativeSessionId: 'cc-act-1',
            title: 'Activities Session',
            status: 'completed',
            resumable: true,
            messageCount: 2,
            messages: [{
              key: 'm1',
              role: 'user',
              content: 'Run tests',
              createdAt: '2026-04-01T00:00:00.000Z',
              activities: [{ id: 'ignored', kind: 'command', toolName: 'Bash', label: 'should not persist in catalog' }],
            }],
          }],
        },
      });
      expect(syncRes.status).toBe(200);
      const sessionKey = syncRes.json.items[0].sessionKey;

      const listRes = await invokeRoute(routes.get('GET /api/host-sessions')!, {
        method: 'GET',
        url: '/api/host-sessions',
        auth: aliceAuth,
      });
      expect(listRes.status).toBe(200);
      const listed = listRes.json.sessions.find((s: any) => s.sessionKey === sessionKey);
      expect(listed).toBeDefined();
      expect(listed.messages).toBeUndefined();
      expect(listed.activities).toBeUndefined();

      const waiter = broker.waitForNextJob({ deviceId: 'dev_act_1', ownerWebId: ALICE_WEB_ID, waitMs: 2_000 });
      const readPromise = invokeRoute(routes.get('GET /api/host-sessions/:sessionKey/messages')!, {
        method: 'GET',
        url: `/api/host-sessions/${sessionKey}/messages`,
        params: { sessionKey },
        auth: aliceAuth,
      });
      const job = (await waiter)!;
      expect(job.op).toBe('read_messages');

      await invokeRoute(routes.get('POST /api/host-sessions/device/jobs/:jobId/complete')!, {
        method: 'POST',
        url: `/api/host-sessions/device/jobs/${job.jobId}/complete`,
        params: { jobId: job.jobId },
        auth: aliceAuth,
        body: {
          deviceId: 'dev_act_1',
          claimToken: job.claimToken,
          outcome: {
            ok: true,
            messages: [
              { key: 'm1', role: 'user', content: 'Run tests', createdAt: '2026-04-01T00:00:00.000Z' },
              {
                key: 'm2',
                role: 'assistant',
                content: '',
                createdAt: '2026-04-01T00:00:01.000Z',
                activities: [{
                  id: 'tu-1\u0000',
                  kind: 'command',
                  toolName: 'Bash',
                  label: 'bun test Bearer secret_token_12345678',
                  detail: 'Exit code 0 with sk-proj-1234567890abcdef1234',
                  status: 'completed',
                }],
              },
            ],
            nextCursor: null,
            hasMore: false,
          },
        },
      });

      const readRes = await readPromise;
      expect(readRes.status).toBe(200);
      expect(readRes.json.messages[0].activities).toBeUndefined();
      expect(readRes.json.messages[1].activities).toEqual([{
        id: 'tu-1',
        kind: 'command',
        toolName: 'Bash',
        label: 'bun test Bearer [REDACTED]',
        detail: 'Exit code 0 with [REDACTED]',
        status: 'completed',
      }]);
    } finally {
      broker.close();
    }
  });

  it('preserves and sanitizes outcome.cwd through parseJobOutcome -> completeJob -> startSession', async () => {
    const catalog = new InMemoryHostSessionCatalogStore();
    const broker = new HostSessionContinueBroker({ defaultWaitMs: 5_000 });
    try {
      const router = new HostTransportRouter([
        new CloudBrokerRelayTransport({ broker, defaultWaitMs: 5_000 }),
      ]);
      const dataPlane = new HostSessionDataPlane({
        catalog,
        router,
        ownedDeviceIds: async () => ['dev_start_cwd'],
      });
      const { server, routes } = makeMockServer();
      registerHostSessionRoutes(server, { dataPlane, broker });
      const aliceAuth = { type: 'solid' as const, webId: ALICE_WEB_ID, requestedPodUrl: ALICE_POD };

      const waiter = broker.waitForNextJob({ deviceId: 'dev_start_cwd', ownerWebId: ALICE_WEB_ID, waitMs: 2_000 });
      const startPromise = invokeRoute(routes.get('POST /api/host-sessions/start')!, {
        method: 'POST',
        url: '/api/host-sessions/start',
        auth: aliceAuth,
        headers: { 'x-xpod-pod-url': ALICE_POD },
        body: {
          deviceId: 'dev_start_cwd',
          harnessId: 'codex',
          prompt: 'init workspace',
        },
      });
      const job = (await waiter)!;
      expect(job.op).toBe('start');

      await invokeRoute(routes.get('POST /api/host-sessions/device/jobs/:jobId/complete')!, {
        method: 'POST',
        url: `/api/host-sessions/device/jobs/${job.jobId}/complete`,
        params: { jobId: job.jobId },
        auth: aliceAuth,
        body: {
          deviceId: 'dev_start_cwd',
          claimToken: job.claimToken,
          outcome: {
            ok: true,
            replyText: 'started',
            newNativeSessionId: 'cx-started-1',
            cwd: '/Users/alice/project\u0000\n',
          },
        },
      });

      const startRes = await startPromise;
      expect(startRes.status).toBe(200);
      expect(startRes.json.cwd).toBe('/Users/alice/project');
      const stored = await catalog.get(ALICE_WEB_ID, startRes.json.sessionKey);
      expect(stored?.cwd).toBe('/Users/alice/project');
    } finally {
      broker.close();
    }
  });

  it('fairly interleaves harnesses in unfiltered catalog.list while preserving filtered and single-harness order', async () => {
    const nowMs = Date.parse('2026-12-31T00:00:00.000Z');
    const inMem = new InMemoryHostSessionCatalogStore({ now: () => nowMs });
    const mockRedis = createMockRedis();
    const redisStore = new RedisHostSessionCatalogStore({ client: mockRedis.client });

    const makeEntry = (
      harnessId: string,
      nativeSessionId: string,
      updatedAtMs: number,
    ): HostSessionCatalogEntry => ({
      sessionKey: deriveHostSessionCatalogKey('dev_fair', harnessId, nativeSessionId),
      ownerWebId: ALICE_WEB_ID,
      podUrl: ALICE_POD,
      harnessId,
      harnessName: harnessId,
      nativeSessionId,
      title: `${harnessId} ${nativeSessionId}`,
      deviceId: 'dev_fair',
      hostId: 'host_fair',
      hostName: 'Mac mini',
      status: 'completed',
      sessionStatus: 'completed',
      resumable: true,
      canTakeover: true,
      canFork: true,
      messageCount: 1,
      createdAt: new Date(updatedAtMs - 1_000).toISOString(),
      updatedAt: new Date(updatedAtMs).toISOString(),
      syncedAt: new Date(nowMs).toISOString(),
      surfaceRole: 'worker',
      hideableAsWorker: true,
      source: 'host-harness',
    });

    const baseTs = Date.parse('2026-12-30T00:00:00.000Z');
    const batch: HostSessionCatalogEntry[] = [
      // 100 newer Codex sessions
      ...Array.from({ length: 100 }, (_, i) => makeEntry('codex', `cx-${i}`, baseTs + 10_000_000 + i * 1_000)),
      // 10 older Antigravity sessions
      ...Array.from({ length: 10 }, (_, i) => makeEntry('antigravity', `agy-${i}`, baseTs + 2_000_000 + i * 1_000)),
      // 10 older Claude Code sessions
      ...Array.from({ length: 10 }, (_, i) => makeEntry('claude-code', `cc-${i}`, baseTs + 1_000_000 + i * 1_000)),
    ];

    await inMem.upsertBatch(ALICE_WEB_ID, batch);
    await redisStore.upsertBatch(ALICE_WEB_ID, batch);

    const countByHarness = (entries: HostSessionCatalogEntry[]): Record<string, number> => {
      const counts: Record<string, number> = {};
      for (const entry of entries) {
        counts[entry.harnessId] = (counts[entry.harnessId] ?? 0) + 1;
      }
      return counts;
    };

    const assertNewestFirst = (entries: HostSessionCatalogEntry[]): void => {
      const timestamps = entries.map((e) => Date.parse(e.updatedAt));
      for (let i = 1; i < timestamps.length; i += 1) {
        expect(timestamps[i]!).toBeLessThanOrEqual(timestamps[i - 1]!);
      }
    };

    // Unfiltered limit=30 selects 10 AGY + 10 Claude + 10 Codex (newest-first overall).
    const memUnfiltered = await inMem.list(ALICE_WEB_ID, { limit: 30 });
    const redisUnfiltered = await redisStore.list(ALICE_WEB_ID, { limit: 30 });
    expect(memUnfiltered).toHaveLength(30);
    expect(redisUnfiltered).toHaveLength(30);
    expect(countByHarness(memUnfiltered)).toEqual({ codex: 10, antigravity: 10, 'claude-code': 10 });
    expect(countByHarness(redisUnfiltered)).toEqual({ codex: 10, antigravity: 10, 'claude-code': 10 });
    assertNewestFirst(memUnfiltered);
    assertNewestFirst(redisUnfiltered);
    expect(redisUnfiltered.map((e) => e.nativeSessionId)).toEqual(memUnfiltered.map((e) => e.nativeSessionId));
    expect(memUnfiltered.slice(0, 10).map((e) => e.nativeSessionId)).toEqual(
      Array.from({ length: 10 }, (_, i) => `cx-${99 - i}`),
    );
    expect(memUnfiltered.slice(10, 20).map((e) => e.nativeSessionId)).toEqual(
      Array.from({ length: 10 }, (_, i) => `agy-${9 - i}`),
    );
    expect(memUnfiltered.slice(20, 30).map((e) => e.nativeSessionId)).toEqual(
      Array.from({ length: 10 }, (_, i) => `cc-${9 - i}`),
    );

    // Filtered harness=codex limit=30 preserves existing behavior (30 newest Codex).
    const memFiltered = await inMem.list(ALICE_WEB_ID, { harness: 'codex', limit: 30 });
    const redisFiltered = await redisStore.list(ALICE_WEB_ID, { harness: 'codex', limit: 30 });
    expect(memFiltered).toHaveLength(30);
    expect(countByHarness(memFiltered)).toEqual({ codex: 30 });
    assertNewestFirst(memFiltered);
    expect(memFiltered.map((e) => e.nativeSessionId)).toEqual(
      Array.from({ length: 30 }, (_, i) => `cx-${99 - i}`),
    );
    expect(redisFiltered.map((e) => e.nativeSessionId)).toEqual(memFiltered.map((e) => e.nativeSessionId));

    // entries.length <= limit preserves exact newest-first ordering.
    const allEntries = await inMem.list(ALICE_WEB_ID, { limit: 200 });
    expect(allEntries).toHaveLength(120);
    assertNewestFirst(allEntries);
    expect(allEntries.map((e) => e.nativeSessionId)).toEqual(
      [...batch].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).map((e) => e.nativeSessionId),
    );

    // Single-harness catalog preserves exact newest-first ordering.
    const singleHarnessStore = new InMemoryHostSessionCatalogStore({ now: () => nowMs });
    await singleHarnessStore.upsertBatch(ALICE_WEB_ID, batch.filter((e) => e.harnessId === 'codex'));
    const singleList = await singleHarnessStore.list(ALICE_WEB_ID, { limit: 5 });
    expect(singleList.map((e) => e.nativeSessionId)).toEqual([ 'cx-99', 'cx-98', 'cx-97', 'cx-96', 'cx-95' ]);
    assertNewestFirst(singleList);

    // Equal newest timestamps tie-break lexicographically on harnessId.
    const tiedStore = new InMemoryHostSessionCatalogStore({ now: () => nowMs });
    await tiedStore.upsertBatch(ALICE_WEB_ID, [
      makeEntry('codex', 'cx-tie-1', baseTs + 5_000),
      makeEntry('codex', 'cx-tie-0', baseTs + 4_000),
      makeEntry('antigravity', 'agy-tie-1', baseTs + 5_000),
      makeEntry('antigravity', 'agy-tie-0', baseTs + 4_000),
    ]);
    const tiedList = await tiedStore.list(ALICE_WEB_ID, { limit: 3 });
    expect(countByHarness(tiedList)).toEqual({ antigravity: 2, codex: 1 });
    assertNewestFirst(tiedList);
  });

  it('prunes vanished device sessions with exact owner/device/harness scoping in both InMemory and Redis catalogs', async () => {
    const nowMs = Date.parse('2026-12-30T12:00:00.000Z');
    const inMem = new InMemoryHostSessionCatalogStore({ now: () => nowMs });
    const mockRedis = createMockRedis();
    const redisStore = new RedisHostSessionCatalogStore({ client: mockRedis.client });

    const makeEntry = (
      ownerWebId: string,
      podUrl: string,
      deviceId: string,
      harnessId: string,
      nativeSessionId: string,
      updatedAtMs: number,
    ): HostSessionCatalogEntry => ({
      sessionKey: deriveHostSessionCatalogKey(deviceId, harnessId, nativeSessionId),
      ownerWebId,
      podUrl,
      harnessId,
      harnessName: harnessId,
      nativeSessionId,
      title: `${harnessId} ${nativeSessionId}`,
      deviceId,
      hostId: `host_${deviceId}`,
      hostName: deviceId,
      status: 'completed',
      sessionStatus: 'completed',
      resumable: true,
      canTakeover: true,
      canFork: true,
      messageCount: 1,
      createdAt: new Date(updatedAtMs - 1_000).toISOString(),
      updatedAt: new Date(updatedAtMs).toISOString(),
      syncedAt: new Date(nowMs).toISOString(),
      surfaceRole: 'worker',
      hideableAsWorker: true,
      source: 'host-harness',
    });

    const aliceKeep = makeEntry(ALICE_WEB_ID, ALICE_POD, 'dev_1', 'codex', 'cx-keep', nowMs - 1_000);
    const aliceGone1 = makeEntry(ALICE_WEB_ID, ALICE_POD, 'dev_1', 'codex', 'cx-gone-1', nowMs - 2_000);
    const aliceGone2 = makeEntry(ALICE_WEB_ID, ALICE_POD, 'dev_1', 'codex', 'cx-gone-2', nowMs - 3_000);
    const aliceOtherHarness = makeEntry(ALICE_WEB_ID, ALICE_POD, 'dev_1', 'claude-code', 'cc-keep', nowMs - 4_000);
    const aliceOtherDevice = makeEntry(ALICE_WEB_ID, ALICE_POD, 'dev_2', 'codex', 'cx-dev2', nowMs - 5_000);
    const bobSameDevice = makeEntry(BOB_WEB_ID, BOB_POD, 'dev_1', 'codex', 'cx-bob', nowMs - 6_000);

    for (const store of [inMem, redisStore]) {
      await store.upsertBatch(ALICE_WEB_ID, [
        aliceKeep,
        aliceGone1,
        aliceGone2,
        aliceOtherHarness,
        aliceOtherDevice,
      ]);
      await store.upsertBatch(BOB_WEB_ID, [bobSameDevice]);
      await store.upsertHarnesses?.(ALICE_WEB_ID, 'dev_1', [
        {
          ownerWebId: ALICE_WEB_ID,
          deviceId: 'dev_1',
          harnessId: 'codex',
          harnessName: 'Codex',
          supportsCreate: true,
          syncedAt: new Date(nowMs).toISOString(),
        },
      ]);
    }

    // Inject a corrupt entry in Alice's Redis hash to verify pruning leaves unparseable records intact.
    const aliceRedisKey = redisCatalogKey(ALICE_WEB_ID);
    mockRedis.hashes.get(aliceRedisKey)!.set('corrupt_entry', '{not-json');

    // Verify pruneDeviceSessions neither creates nor rotates catalogEpoch.
    const epochKey = redisCatalogEpochKey();
    const epochBefore = mockRedis.strings.get(epochKey);

    const keepSet = new Set([aliceKeep.sessionKey]);
    const harnessScope = new Set([' CODEX ']);
    const memPrunedScoped = await inMem.pruneDeviceSessions(ALICE_WEB_ID, 'dev_1', keepSet, harnessScope);
    const redisPrunedScoped = await redisStore.pruneDeviceSessions(ALICE_WEB_ID, 'dev_1', keepSet, harnessScope);
    expect(memPrunedScoped).toBe(2);
    expect(redisPrunedScoped).toBe(2);
    expect(mockRedis.strings.get(epochKey)).toBe(epochBefore);

    const expectedAfterScoped = [
      aliceKeep.sessionKey,
      aliceOtherHarness.sessionKey,
      aliceOtherDevice.sessionKey,
    ];
    expect((await inMem.list(ALICE_WEB_ID, { limit: 50 })).map((e) => e.sessionKey)).toEqual(expectedAfterScoped);
    expect((await redisStore.list(ALICE_WEB_ID, { limit: 50 })).map((e) => e.sessionKey)).toEqual(expectedAfterScoped);
    expect(mockRedis.hashes.get(aliceRedisKey)?.has(aliceGone1.sessionKey)).toBe(false);
    expect(mockRedis.hashes.get(aliceRedisKey)?.has(aliceGone2.sessionKey)).toBe(false);
    expect(mockRedis.hashes.get(aliceRedisKey)?.has('corrupt_entry')).toBe(true);
    expect((await redisStore.list(BOB_WEB_ID, { limit: 50 })).map((e) => e.sessionKey)).toEqual([bobSameDevice.sessionKey]);
    expect((await inMem.list(BOB_WEB_ID, { limit: 50 })).map((e) => e.sessionKey)).toEqual([bobSameDevice.sessionKey]);
    expect(await redisStore.listHarnesses(ALICE_WEB_ID, 'dev_1')).toHaveLength(1);

    // Unscoped prune on (ALICE_WEB_ID, 'dev_1') removes the remaining claude-code entry on dev_1 only.
    const memPrunedAll = await inMem.pruneDeviceSessions(ALICE_WEB_ID, 'dev_1', keepSet);
    const redisPrunedAll = await redisStore.pruneDeviceSessions(ALICE_WEB_ID, 'dev_1', keepSet);
    expect(memPrunedAll).toBe(1);
    expect(redisPrunedAll).toBe(1);
    expect(mockRedis.strings.get(epochKey)).toBe(epochBefore);

    // Even when no epoch exists yet, pruneDeviceSessions must not create one.
    mockRedis.strings.delete(epochKey);
    const freshPruneCount = await redisStore.pruneDeviceSessions(ALICE_WEB_ID, 'dev_2', new Set());
    expect(freshPruneCount).toBe(1);
    expect(mockRedis.strings.has(epochKey)).toBe(false);

    const expectedAfterAll = [aliceKeep.sessionKey];
    expect((await inMem.list(ALICE_WEB_ID, { limit: 50 })).map((e) => e.sessionKey)).toEqual([aliceKeep.sessionKey, aliceOtherDevice.sessionKey]);
    expect((await redisStore.list(ALICE_WEB_ID, { limit: 50 })).map((e) => e.sessionKey)).toEqual(expectedAfterAll);
    expect((await redisStore.list(BOB_WEB_ID, { limit: 50 })).map((e) => e.sessionKey)).toEqual([bobSameDevice.sessionKey]);
    expect(await redisStore.listHarnesses(ALICE_WEB_ID, 'dev_1')).toHaveLength(1);
  });

  it('updates catalog entry in place when mode=fork returns migrated=true instead of creating a duplicate hs_fork row', async () => {
    const now = new Date('2027-01-02T17:40:00.000Z');
    const catalog = new InMemoryHostSessionCatalogStore({ now: () => now.getTime() });
    const appSourcePath = '/Users/alice/.gemini/antigravity/brain/agy-app-migrate-1/.system_generated/logs/transcript.jsonl';
    const sessionKey = deriveHostSessionCatalogKey('dev_agy', 'antigravity', 'agy-app-migrate-1');

    await catalog.upsertBatch(ALICE_WEB_ID, [{
      sessionKey,
      ownerWebId: ALICE_WEB_ID,
      podUrl: ALICE_POD,
      harnessId: 'antigravity',
      harnessName: 'Antigravity',
      nativeSessionId: 'agy-app-migrate-1',
      title: 'Desktop App Chat',
      deviceId: 'dev_agy',
      hostId: 'host_agy',
      hostName: 'Alice Mac',
      sourcePath: appSourcePath,
      status: 'completed',
      sessionStatus: 'completed',
      resumable: false,
      canTakeover: false,
      canFork: true,
      canMigrate: true,
      canContinueWhileActive: false,
      executorId: 'agy-acp',
      messageCount: 4,
      createdAt: '2027-01-02T17:00:00.000Z',
      updatedAt: '2027-01-02T17:30:00.000Z',
      syncedAt: '2027-01-02T17:30:00.000Z',
      surfaceRole: 'worker',
      hideableAsWorker: true,
      source: 'host-harness',
    }]);

    const router = {
      invoke: async () => ({
        transportId: 'direct-http',
        result: {
          replyText: 'Migrated natively!',
          migrated: true,
          model: 'gemini-pro-orchestrator-neon',
        },
      }),
    } as unknown as HostTransportRouter;

    const dataPlane = new HostSessionDataPlane({
      catalog,
      router,
      now: () => now,
    });

    const res = await dataPlane.continueSession(
      {
        auth: { type: 'solid', webId: ALICE_WEB_ID, requestedPodUrl: ALICE_POD },
        podUrl: ALICE_POD,
      },
      sessionKey,
      { prompt: 'Promote and continue', mode: 'fork' },
    );

    expect(res.statusCode).toBe(200);
    expect(res.payload.migrated).toBe(true);
    expect(res.payload.sessionKey).toBe(sessionKey);
    expect(res.payload.threadId).toBe(sessionKey);
    expect(res.payload.forkedThreadId).toBeUndefined();
    expect(res.payload.forkedThreadIri).toBeUndefined();
    expect(res.payload.nativeSessionId).toBe('agy-app-migrate-1');

    // No duplicate hs_fork_* row should be created.
    const allEntries = await catalog.list(ALICE_WEB_ID, { limit: 50 });
    expect(allEntries).toHaveLength(1);
    const updated = allEntries[0]!;
    expect(updated.sessionKey).toBe(sessionKey);
    expect(updated.resumable).toBe(true);
    expect(updated.canTakeover).toBe(true);
    expect(updated.canFork).toBe(true);
    expect(updated.canMigrate).toBe(false);
    expect(updated.canContinueWhileActive).toBe(true);
    expect(updated.sourcePath).toBeUndefined();
    expect(updated.messageCount).toBe(6);
    expect(updated.model).toBe('gemini-pro-orchestrator-neon');
    expect(updated.lastMessagePreview).toBe('Migrated natively!');
  });
});
