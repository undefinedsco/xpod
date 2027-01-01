import { mkdtemp, mkdir, writeFile, readFile, appendFile, utimes } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { ApiServer } from '../../src/api/ApiServer';
import { AuthMiddleware } from '../../src/api/middleware/AuthMiddleware';
import { registerHostSessionRoutes } from '../../src/api/handlers/HostSessionSyncHandler';
import { HostSessionContinueBroker } from '../../src/api/service/HostSessionContinueBroker';
import { HostSessionDataPlane, HostTransportRouter, CloudBrokerRelayTransport, InMemoryHostSessionCatalogStore } from '../../src/api/service/host-sessions';
import { executeHostRpc, type HostRpcResult } from '../../packages/xpod-client/src/host-sessions/rpc-executor';
import { HostHarnessScannerRegistry } from '../../packages/xpod-client/src/host-sessions/registry';
import { CodexSessionScanner } from '../../packages/xpod-client/src/host-sessions/scanners/codex';
interface FixtureMessage {
  key: string;
  role: string;
  content: string;
  createdAt: string;
  activities: Array<{
    id: string;
    status?: string;
  }>;
}
interface FixturePageInfo {
  version: number;
  oldestCursor: string;
  newestCursor: string;
  hasOlder: boolean;
  hasNewer: boolean;
  uncertainMirrors?: boolean;
}
interface FixtureResponse {
  items: Array<{
    nativeSessionId: string;
    sessionKey: string;
  }>;
  messages: FixtureMessage[];
  pageInfo: FixturePageInfo;
  error?: string;
}
interface FixtureRpcRequest {
  page?: {
    mode: string;
    cursor?: string;
  };
}
const owner = 'https://pod.example.test/owner/profile/card#me',
  pod = 'https://pod.example.test/owner/',
  device = 'synthetic-device',
  session = 'fixture-session';
const line = (i: number) => JSON.stringify({
  timestamp: new Date(Date.UTC(2027, 0, 1, 0, 0, i)).toISOString(),
  type: 'response_item',
  payload: {
    type: 'message',
    role: i % 2 ? 'assistant' : 'user',
    content: [{
      type: i % 2 ? 'output_text' : 'input_text',
      text: `entry-${String(i).padStart(4, '0')}`
    }]
  }
}) + '\n';
async function setup(count = 260, filename = 'rollout-fixture.jsonl') {
  await mkdir(resolve('.test-data'), {
    recursive: true
  });
  const home = await mkdtemp(resolve('.test-data/host-session-history-'));
  const dir = join(home, '.codex', 'sessions', '2027', '01', '01');
  await mkdir(dir, {
    recursive: true
  });
  const file = join(dir, filename);
  await writeFile(file, JSON.stringify({
    timestamp: '2027-01-01T00:00:00.000Z',
    type: 'session_meta',
    payload: {
      id: session,
      cwd: home
    }
  }) + '\n' + Array.from({
    length: count
  }, (_, i) => line(i)).join(''));
  await writeFile(join(dir, 'rollout-other.jsonl'), JSON.stringify({
    timestamp: '2027-01-01T00:00:00.000Z',
    type: 'session_meta',
    payload: {
      id: 'fixture-other',
      cwd: home
    }
  }) + '\n' + line(1) + line(2));
  const registry = new HostHarnessScannerRegistry().register(new CodexSessionScanner());
  const broker = new HostSessionContinueBroker({
    defaultWaitMs: 3000
  });
  const catalog = new InMemoryHostSessionCatalogStore();
  const plane = new HostSessionDataPlane({
    catalog,
    router: new HostTransportRouter([new CloudBrokerRelayTransport({
      broker,
      defaultWaitMs: 3000
    })]),
    defaultReadTimeoutMs: 3000
  });
  const server = new ApiServer({
    host: '127.0.0.1',
    port: 0,
    authMiddleware: new AuthMiddleware({
      authenticator: {
        canAuthenticate: () => true,
        authenticate: async () => ({
          success: true,
          context: {
            type: 'solid',
            webId: owner
          }
        })
      }
    })
  });
  registerHostSessionRoutes(server, {
    service: {
      syncBatch: () => {
        throw Error('unexpected Pod write');
      },
      listSessions: () => {
        throw Error('unexpected Pod read');
      }
    } as never,
    continueService: {
      continueSession: () => {
        throw Error('unexpected continuation');
      }
    } as never,
    dataPlane: plane,
    broker
  });
  await server.start();
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('no loopback');
  const base = `http://127.0.0.1:${address.port}`;
  const sync = await fetch(base + '/api/host-sessions/sync', {
    method: 'POST',
    headers: {
      authorization: 'Bearer synthetic',
      'content-type': 'application/json',
      'x-xpod-pod-url': pod
    },
    body: JSON.stringify({
      hostId: 'host',
      hostName: 'fixture',
      deviceId: device,
      syncedAt: '2027-01-01T00:00:00.000Z',
      sessions: [{
        harnessId: 'codex',
        harnessName: 'Codex',
        nativeSessionId: session,
        title: 'fixture',
        status: 'completed',
        resumable: true,
        messageCount: 260,
        updatedAt: '2027-01-01T00:00:00.000Z'
      }, {
        harnessId: 'codex',
        harnessName: 'Codex',
        nativeSessionId: 'fixture-other',
        title: 'other',
        status: 'completed',
        resumable: true,
        messageCount: 2,
        updatedAt: '2027-01-01T00:00:00.000Z'
      }]
    })
  });
  expect(sync.status).toBe(200);
  const items = ((await sync.json()) as FixtureResponse).items;
  const matchingSession = items.find(item => item.nativeSessionId === session);
  const otherSession = items.find(item => item.nativeSessionId === 'fixture-other');
  if (!matchingSession || !otherSession) throw new Error('Synthetic sessions are missing');
  const key = matchingSession.sessionKey;
  const otherKey = otherSession.sessionKey;
  const sync2 = await fetch(base + '/api/host-sessions/sync', {
    method: 'POST',
    headers: {
      authorization: 'Bearer synthetic',
      'content-type': 'application/json',
      'x-xpod-pod-url': pod
    },
    body: JSON.stringify({
      hostId: 'host2',
      hostName: 'fixture2',
      deviceId: 'other-device',
      syncedAt: '2027-01-01T00:00:00.000Z',
      sessions: [{
        harnessId: 'codex',
        harnessName: 'Codex',
        nativeSessionId: session,
        title: 'fixture2',
        status: 'completed',
        resumable: true,
        messageCount: 260,
        updatedAt: '2027-01-01T00:00:00.000Z'
      }]
    })
  });
  expect(sync2.status).toBe(200);
  const otherDeviceKey = ((await sync2.json()) as FixtureResponse).items[0].sessionKey;
  const read = async (query: string, selectedKey = key, targetDevice = device, rpcOverride?: () => Promise<HostRpcResult>) => {
    const waiter = broker.waitForNextJob({
      deviceId: targetDevice,
      ownerWebId: owner,
      waitMs: 3000
    });
    const pending = fetch(`${base}/api/host-sessions/${encodeURIComponent(selectedKey)}/messages?${query}`, {
      headers: {
        authorization: 'Bearer synthetic',
        'x-xpod-pod-url': pod
      }
    });
    const event = await Promise.race([waiter.then(job => ({
      kind: 'job' as const,
      job
    })), pending.then(response => ({
      kind: 'response' as const,
      response
    }))]);
    if (event.kind === 'response') return {
      response: event.response,
      job: undefined,
      rpc: undefined
    };
    const job = event.job;
    if (!job) throw Error('no RPC job');
    expect(job.op).toBe('read_messages');
    const rpc = rpcOverride ? await rpcOverride() : await executeHostRpc(job.op, job.request, {
      scannerRegistry: registry,
      homeDir: home,
      deviceId: targetDevice
    });
    const outcome = rpc.ok ? {
      ok: true,
      ...rpc.result
    } : {
      ok: false,
      code: rpc.error.code,
      message: rpc.error.message
    };
    await broker.completeJob({
      jobId: job.jobId,
      claimToken: job.claimToken,
      deviceId: targetDevice,
      ownerWebId: owner,
      outcome: outcome as never
    });
    const response = await pending;
    if (rpc.ok && query.includes('page=')) expect(broker.getJobStatus(job.jobId, owner)?.result).toBeUndefined();
    return {
      response,
      job,
      rpc
    };
  };
  return {
    home,
    file,
    server,
    broker,
    read,
    key,
    otherKey,
    otherDeviceKey,
    registry,
    base
  };
}
it('latest over real HTTP and broker RPC shows 50 newest from 260 synthetic Codex messages', async () => {
  const f = await setup();
  try {
    const hash = await readFile(f.file);
    const result = await f.read('page=latest&limit=50');
    expect(result.response.status).toBe(200);
    const body = (await result.response.json()) as FixtureResponse;
    expect((result.job?.request as FixtureRpcRequest | undefined)?.page).toEqual({
      mode: 'latest'
    });
    expect(body.pageInfo).toMatchObject({
      version: 1,
      hasOlder: true,
      hasNewer: false
    });
    expect(body.messages.map((m: FixtureMessage) => m.content)).toEqual(Array.from({
      length: 50
    }, (_, i) => `entry-${String(i + 210).padStart(4, '0')}`));
    expect(createHash('sha256').update(await readFile(f.file)).digest('hex')).toBe(createHash('sha256').update(hash).digest('hex'));
  } finally {
    await f.server.stop();
    f.broker.close();
  }
}, 15000);
it('history scroll and live tail preserve every boundary with one synthetic session', async () => {
  const f = await setup();
  try {
    const latest = await f.read('page=latest&limit=50');
    const first = (await latest.response.json()) as FixtureResponse;
    expect(first.messages.map((m: FixtureMessage) => m.content)).toEqual(Array.from({
      length: 50
    }, (_, i) => `entry-${String(i + 210).padStart(4, '0')}`));
    expect(first.pageInfo).toMatchObject({
      version: 1,
      hasOlder: true,
      hasNewer: false
    });
    const tail = first.pageInfo.newestCursor;
    let oldest = first.pageInfo.oldestCursor;
    let all = first.messages.map((m: FixtureMessage) => m.content);
    let pages = 0;
    while (oldest) {
      const result = await f.read(new URLSearchParams({
        page: 'before',
        cursor: oldest,
        limit: '50'
      }).toString());
      const page = (await result.response.json()) as FixtureResponse;
      expect(result.response.status).toBe(200);
      expect((result.job?.request as FixtureRpcRequest | undefined)?.page).toEqual({
        mode: 'before',
        cursor: oldest
      });
      expect(page.pageInfo.version).toBe(1);
      expect(page.pageInfo.hasNewer).toBe(true);
      expect(page.messages.length).toBeGreaterThan(0);
      expect(page.messages.length).toBeLessThanOrEqual(50);
      expect(page.pageInfo.newestCursor).not.toBe(oldest);
      all = [...page.messages.map((m: FixtureMessage) => m.content), ...all];
      pages++;
      if (!page.pageInfo.hasOlder) break;
      expect(page.pageInfo.oldestCursor).not.toBe(oldest);
      oldest = page.pageInfo.oldestCursor;
      expect(pages).toBeLessThanOrEqual(6);
    }
    expect(pages).toBe(5);
    expect(all).toEqual(Array.from({
      length: 260
    }, (_, i) => `entry-${String(i).padStart(4, '0')}`));
    await appendFile(f.file, line(260) + line(261));
    const stableHash = createHash('sha256').update(await readFile(f.file)).digest('hex');
    const newer = await f.read(new URLSearchParams({
      page: 'after',
      cursor: tail,
      limit: '50'
    }).toString());
    const next = (await newer.response.json()) as FixtureResponse;
    expect(newer.response.status).toBe(200);
    expect((newer.job?.request as FixtureRpcRequest | undefined)?.page).toEqual({
      mode: 'after',
      cursor: tail
    });
    expect(next.messages.map((m: FixtureMessage) => m.content)).toEqual(['entry-0260', 'entry-0261']);
    expect(next.pageInfo.hasNewer).toBe(false);
    expect(new Set([...all, ...next.messages.map((m: FixtureMessage) => m.content)]).size).toBe(262);
    expect(createHash('sha256').update(await readFile(f.file)).digest('hex')).toBe(stableHash);
  } finally {
    await f.server.stop();
    f.broker.close();
  }
}, 30000);
it('redacts synthetic secrets from a newly appended tail', async () => {
  const f = await setup();
  try {
    const latest = await f.read('page=latest&limit=50');
    const first = (await latest.response.json()) as FixtureResponse;
    const raw = JSON.stringify({
      timestamp: '2027-01-01T00:10:00Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{
          type: 'output_text',
          text: 'Bearer fixture_secret_12345'
        }]
      }
    }) + '\n';
    await appendFile(f.file, raw);
    const tail = await f.read(new URLSearchParams({
      page: 'after',
      cursor: first.pageInfo.newestCursor,
      limit: '50'
    }).toString());
    const body = (await tail.response.json()) as FixtureResponse;
    expect(tail.response.status).toBe(200);
    expect(JSON.stringify(body)).not.toContain('fixture_secret_12345');
    expect(JSON.stringify(body)).toContain('[REDACTED]');
  } finally {
    await f.server.stop();
    f.broker.close();
  }
}, 15000);
it('rejects foreign session and truncated-file cursors without returning history', async () => {
  const f = await setup();
  try {
    const latest = await f.read('page=latest&limit=50');
    const page = (await latest.response.json()) as FixtureResponse;
    const cursor = page.pageInfo.oldestCursor;
    const query = new URLSearchParams({
      page: 'before',
      cursor,
      limit: '50'
    }).toString();
    const foreign = await f.read(query, f.otherKey);
    expect(foreign.response.status).toBeGreaterThanOrEqual(400);
    const rejected = (await foreign.response.json()) as FixtureResponse;
    expect(rejected.messages ?? []).toHaveLength(0);
    await writeFile(f.file, JSON.stringify({
      timestamp: '2027-01-01T00:00:00.000Z',
      type: 'session_meta',
      payload: {
        id: session,
        cwd: f.home
      }
    }) + '\n' + line(2));
    const stale = await f.read(query);
    expect(stale.response.status).toBeGreaterThanOrEqual(400);
    const staleBody = (await stale.response.json()) as FixtureResponse;
    expect(staleBody.messages ?? []).toHaveLength(0);
  } finally {
    await f.server.stop();
    f.broker.close();
  }
}, 20000);
it('rejects a cursor issued for another device', async () => {
  const f = await setup();
  try {
    const latest = await f.read('page=latest&limit=50');
    const first = (await latest.response.json()) as FixtureResponse;
    const q = new URLSearchParams({
      page: 'before',
      cursor: first.pageInfo.oldestCursor,
      limit: '50'
    }).toString();
    const other = await f.read(q, f.otherDeviceKey, 'other-device');
    expect(other.response.status).toBeGreaterThanOrEqual(400);
    const body = (await other.response.json()) as FixtureResponse;
    expect(body.messages ?? []).toHaveLength(0);
  } finally {
    await f.server.stop();
    f.broker.close();
  }
}, 15000);
it.each(['page=latest&cursor=unexpected&limit=50', 'page=before&limit=50', 'page=after&limit=50', 'page=unknown&limit=50'])('rejects invalid page query %s', async query => {
  const f = await setup();
  try {
    const result = await f.read(query);
    expect(result.response.status).toBeGreaterThanOrEqual(400);
    const body = (await result.response.json()) as FixtureResponse;
    expect(body.messages ?? []).toHaveLength(0);
  } finally {
    await f.server.stop();
    f.broker.close();
  }
}, 10000);
it('new paging never silently presents a legacy host response as a valid page', async () => {
  const f = await setup();
  try {
    const legacy = async (): Promise<HostRpcResult> => ({
      ok: true,
      result: {
        messages: [{
          key: 'legacy',
          role: 'user',
          content: 'legacy',
          createdAt: '2027-01-01T00:00:00Z'
        }],
        nextCursor: null,
        hasMore: false
      }
    });
    const response = await f.read('page=latest&limit=50', f.key, 'synthetic-device', legacy);
    expect(response.response.status).toBeGreaterThanOrEqual(400);
    const body = (await response.response.json()) as FixtureResponse;
    expect(body.pageInfo).toBeUndefined();
  } finally {
    await f.server.stop();
    f.broker.close();
  }
}, 15000);
it('legacy callers retain legacy responses without an invented page capability', async () => {
  const f = await setup();
  try {
    const legacy = async (): Promise<HostRpcResult> => ({
      ok: true,
      result: {
        messages: [{
          key: 'legacy',
          role: 'user',
          content: 'legacy',
          createdAt: '2027-01-01T00:00:00Z'
        }],
        nextCursor: null,
        hasMore: false
      }
    });
    const response = await f.read('limit=50', f.key, 'synthetic-device', legacy);
    expect(response.response.status).toBe(200);
    const body = (await response.response.json()) as FixtureResponse;
    expect(body.messages[0].content).toBe('legacy');
    expect(body.pageInfo).toBeUndefined();
  } finally {
    await f.server.stop();
    f.broker.close();
  }
}, 15000);
it('rejects an opaque malformed cursor without returning history', async () => {
  const f = await setup();
  try {
    const result = await f.read('page=before&cursor=not-a-real-cursor&limit=50');
    expect(result.response.status).toBeGreaterThanOrEqual(400);
    expect(result.response.status).toBeLessThan(500);
    const body = (await result.response.json()) as FixtureResponse;
    expect(body.messages ?? []).toHaveLength(0);
  } finally {
    await f.server.stop();
    f.broker.close();
  }
}, 15000);
it('empty latest creates a live cursor that can receive the first appended message', async () => {
  const f = await setup(0);
  try {
    const initial = await f.read('page=latest&limit=50');
    expect(initial.response.status).toBe(200);
    const page = (await initial.response.json()) as FixtureResponse;
    expect(page.messages).toEqual([]);
    expect(page.pageInfo.version).toBe(1);
    expect(page.pageInfo.hasOlder).toBe(false);
    expect(page.pageInfo.hasNewer).toBe(false);
    expect(typeof page.pageInfo.newestCursor).toBe('string');
    await appendFile(f.file, line(0));
    const follow = await f.read(new URLSearchParams({
      page: 'after',
      cursor: page.pageInfo.newestCursor,
      limit: '50'
    }).toString());
    expect(follow.response.status).toBe(200);
    const body = (await follow.response.json()) as FixtureResponse;
    expect(body.messages.map((m: FixtureMessage) => m.content)).toEqual(['entry-0000']);
  } finally {
    await f.server.stop();
    f.broker.close();
  }
}, 15000);
it('preserves two genuine adjacent same-text user messages without IDs', async () => {
  const f = await setup();
  try {
    const prior = await f.read('page=latest&limit=50');
    const first = (await prior.response.json()) as FixtureResponse;
    const response = JSON.stringify({
      timestamp: '2027-01-01T00:10:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{
          type: 'input_text',
          text: 'repeat intentionally'
        }]
      }
    }) + '\n';
    await appendFile(f.file, response + response);
    const current = await f.read(new URLSearchParams({
      page: 'after',
      cursor: first.pageInfo.newestCursor,
      limit: '50'
    }).toString());
    expect(current.response.status).toBe(200);
    const page = (await current.response.json()) as FixtureResponse;
    expect(page.messages.map((m: FixtureMessage) => m.content)).toEqual(['repeat intentionally', 'repeat intentionally']);
  } finally {
    await f.server.stop();
    f.broker.close();
  }
}, 15000);
it('keeps tool call/result together across a one-item live page boundary', async () => {
  const f = await setup();
  try {
    const prior = await f.read('page=latest&limit=50');
    const first = (await prior.response.json()) as FixtureResponse;
    const ts = '2027-01-01T00:10:00.000Z';
    const call = JSON.stringify({
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'function_call',
        call_id: 'fixture-call',
        name: 'shell',
        arguments: '{"command":"echo fixture"}'
      }
    }) + '\n';
    const out = JSON.stringify({
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'fixture-call',
        output: {
          exit_code: 0,
          stdout: 'ok'
        }
      }
    }) + '\n';
    const answer = JSON.stringify({
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{
          type: 'output_text',
          text: 'tool finished'
        }]
      }
    }) + '\n';
    await appendFile(f.file, call + out + answer);
    const one = await f.read(new URLSearchParams({
      page: 'after',
      cursor: first.pageInfo.newestCursor,
      limit: '1'
    }).toString());
    expect(one.response.status).toBe(200);
    const page = (await one.response.json()) as FixtureResponse;
    expect(page.messages).toHaveLength(1);
    expect(page.messages[0].activities).toHaveLength(1);
    expect(page.messages[0].activities[0]).toMatchObject({
      id: 'fixture-call',
      status: 'completed'
    });
    const two = await f.read(new URLSearchParams({
      page: 'after',
      cursor: page.pageInfo.newestCursor,
      limit: '1'
    }).toString());
    expect(two.response.status).toBe(200);
    const next = (await two.response.json()) as FixtureResponse;
    expect(next.messages.map((m: FixtureMessage) => m.content)).toEqual(['tool finished']);
  } finally {
    await f.server.stop();
    f.broker.close();
  }
}, 15000);
it('keeps unprovable no-ID mirrors and explicitly marks uncertainty', async () => {
  const f = await setup();
  try {
    const prior = await f.read('page=latest&limit=50');
    const first = (await prior.response.json()) as FixtureResponse;
    const ts = '2027-01-01T00:10:00.000Z';
    await appendFile(f.file, JSON.stringify({
      timestamp: ts,
      type: 'event_msg',
      payload: {
        type: 'user_message',
        message: 'uncertain-text'
      }
    }) + '\n' + JSON.stringify({
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{
          type: 'input_text',
          text: 'uncertain-text'
        }]
      }
    }) + '\n');
    const current = await f.read(new URLSearchParams({
      page: 'after',
      cursor: first.pageInfo.newestCursor,
      limit: '50'
    }).toString());
    expect(current.response.status).toBe(200);
    const page = (await current.response.json()) as FixtureResponse;
    expect(page.messages.map((m: FixtureMessage) => m.content)).toEqual(['uncertain-text', 'uncertain-text']);
    expect(page.pageInfo.uncertainMirrors).toBe(true);
  } finally {
    await f.server.stop();
    f.broker.close();
  }
}, 15000);
it('deduplicates turn-proven mirrors across pages and separate live polls', async () => {
  const f = await setup();
  try {
    const prior = await f.read('page=latest&limit=50');
    const first = (await prior.response.json()) as FixtureResponse;
    const ts = '2027-01-01T00:10:00.000Z';
    const record = (type: string, payload: Record<string, unknown>) => JSON.stringify({
      timestamp: ts,
      type,
      payload
    }) + '\n';
    await appendFile(f.file, record('event_msg', {
      type: 'task_started',
      turn_id: 'synthetic-turn'
    }) + record('event_msg', {
      type: 'user_message',
      message: 'turn-user'
    }) + record('response_item', {
      type: 'message',
      role: 'user',
      content: [{
        type: 'input_text',
        text: 'turn-user'
      }]
    }) + record('response_item', {
      type: 'message',
      role: 'assistant',
      content: [{
        type: 'output_text',
        text: 'turn-assistant'
      }]
    }) + record('event_msg', {
      type: 'agent_message',
      message: 'turn-assistant'
    }) + record('event_msg', {
      type: 'task_complete',
      turn_id: 'synthetic-turn'
    }));
    const one = await f.read(new URLSearchParams({
      page: 'after',
      cursor: first.pageInfo.newestCursor,
      limit: '1'
    }).toString());
    expect(one.response.status).toBe(200);
    const a = (await one.response.json()) as FixtureResponse;
    expect(a.messages.map((m: FixtureMessage) => m.content)).toEqual(['turn-user']);
    const two = await f.read(new URLSearchParams({
      page: 'after',
      cursor: a.pageInfo.newestCursor,
      limit: '1'
    }).toString());
    expect(two.response.status).toBe(200);
    const b = (await two.response.json()) as FixtureResponse;
    expect(b.messages.map((m: FixtureMessage) => m.content)).toEqual(['turn-assistant']);
    await appendFile(f.file, record('event_msg', {
      type: 'task_started',
      turn_id: 'next-turn'
    }) + record('event_msg', {
      type: 'user_message',
      message: 'split-turn'
    }));
    const three = await f.read(new URLSearchParams({
      page: 'after',
      cursor: b.pageInfo.newestCursor,
      limit: '1'
    }).toString());
    expect(three.response.status).toBe(200);
    const c = (await three.response.json()) as FixtureResponse;
    expect(c.messages.map((m: FixtureMessage) => m.content)).toEqual(['split-turn']);
    await appendFile(f.file, record('response_item', {
      type: 'message',
      role: 'user',
      content: [{
        type: 'input_text',
        text: 'split-turn'
      }]
    }) + record('response_item', {
      type: 'message',
      role: 'assistant',
      content: [{
        type: 'output_text',
        text: 'next-answer'
      }]
    }));
    const four = await f.read(new URLSearchParams({
      page: 'after',
      cursor: c.pageInfo.newestCursor,
      limit: '2'
    }).toString());
    expect(four.response.status).toBe(200);
    const d = (await four.response.json()) as FixtureResponse;
    expect(d.messages.map((m: FixtureMessage) => m.content)).toEqual(['next-answer']);
  } finally {
    await f.server.stop();
    f.broker.close();
  }
}, 20000);
it('cursor does not expose raw file identity or a naked message digest', async () => {
  const f = await setup();
  try {
    const latest = await f.read('page=latest&limit=50');
    const page = (await latest.response.json()) as FixtureResponse;
    const token = page.pageInfo.newestCursor;
    const decoded = Buffer.from(token, 'base64url').toString('utf8');
    const stat = await import('node:fs/promises').then(fs => fs.stat(f.file));
    const naked = createHash('sha256').update('assistant\0entry-0259').digest('hex');
    expect(decoded).not.toContain('entry-0259');
    expect(decoded).not.toContain(String(stat.ino));
    expect(decoded).not.toContain(String(stat.dev));
    expect(decoded).not.toContain(naked);
  } finally {
    await f.server.stop();
    f.broker.close();
  }
}, 15000);
it('marks uncertainty when an unidentifiable mirror arrives in the next live poll', async () => {
  const f = await setup();
  try {
    const prior = await f.read('page=latest&limit=50');
    const first = (await prior.response.json()) as FixtureResponse;
    const ts = '2027-01-01T00:10:00.000Z';
    await appendFile(f.file, JSON.stringify({
      timestamp: ts,
      type: 'event_msg',
      payload: {
        type: 'user_message',
        message: 'split-uncertain'
      }
    }) + '\n');
    const one = await f.read(new URLSearchParams({
      page: 'after',
      cursor: first.pageInfo.newestCursor,
      limit: '50'
    }).toString());
    const page = (await one.response.json()) as FixtureResponse;
    expect(page.messages.map((m: FixtureMessage) => m.content)).toEqual(['split-uncertain']);
    await appendFile(f.file, JSON.stringify({
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{
          type: 'input_text',
          text: 'split-uncertain'
        }]
      }
    }) + '\n');
    const two = await f.read(new URLSearchParams({
      page: 'after',
      cursor: page.pageInfo.newestCursor,
      limit: '50'
    }).toString());
    expect(two.response.status).toBe(200);
    const next = (await two.response.json()) as FixtureResponse;
    expect(next.messages.map((m: FixtureMessage) => m.content)).toEqual(['split-uncertain']);
    expect(next.pageInfo.uncertainMirrors).toBe(true);
  } finally {
    await f.server.stop();
    f.broker.close();
  }
}, 15000);
it('does not assert tool success for an output with no explicit status', async () => {
  const f = await setup();
  try {
    const prior = await f.read('page=latest&limit=50');
    const first = (await prior.response.json()) as FixtureResponse;
    const ts = '2027-01-01T00:10:00.000Z';
    await appendFile(f.file, JSON.stringify({
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'function_call',
        call_id: 'uncertain-call',
        name: 'shell',
        arguments: '{}'
      }
    }) + '\n' + JSON.stringify({
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'uncertain-call',
        output: 'ok'
      }
    }) + '\n');
    const response = await f.read(new URLSearchParams({
      page: 'after',
      cursor: first.pageInfo.newestCursor,
      limit: '50'
    }).toString());
    expect(response.response.status).toBe(200);
    const page = (await response.response.json()) as FixtureResponse;
    expect(page.messages).toHaveLength(1);
    expect(page.messages[0].activities[0].id).toBe('uncertain-call');
    expect(page.messages[0].activities[0].status).toBeUndefined();
  } finally {
    await f.server.stop();
    f.broker.close();
  }
}, 15000);
it('finds an older named session among more than 260 newer Codex files', async () => {
  const f = await setup(260, 'rollout-2027-01-01T00-00-00-fixture-session.jsonl');
  try {
    const dir = resolve(f.home, '.codex/sessions/2027/01/01');
    await utimes(f.file, new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'));
    await Promise.all(Array.from({
      length: 265
    }, async (_, i) => {
      const id = `decoy-${String(i).padStart(4, '0')}`;
      await writeFile(join(dir, `rollout-2027-01-01T01-00-00-${id}.jsonl`), JSON.stringify({
        type: 'session_meta',
        payload: {
          id,
          cwd: f.home
        }
      }) + '\n' + JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{
            type: 'input_text',
            text: 'x'.repeat(49152)
          }]
        }
      }) + '\n');
    }));
    const result = await f.read('page=latest&limit=50');
    expect(result.response.status).toBe(200);
    const body = (await result.response.json()) as FixtureResponse;
    expect(body.messages.map((m: FixtureMessage) => m.content)).toEqual(Array.from({
      length: 50
    }, (_, i) => `entry-${String(i + 210).padStart(4, '0')}`));
  } finally {
    await f.server.stop();
    f.broker.close();
  }
}, 15000);
it('shows sparse newest messages after a very large older tool output without silently hiding older history', async () => {
  const f = await setup();
  try {
    const meta = JSON.stringify({
      timestamp: '2027-01-01T00:00:00Z',
      type: 'session_meta',
      payload: {
        id: session,
        cwd: f.home
      }
    }) + '\n';
    const tool = JSON.stringify({
      timestamp: '2027-01-01T00:01:00Z',
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'old-large-tool',
        output: 'x'.repeat(2 * 1024 * 1024)
      }
    }) + '\n';
    await writeFile(f.file, meta + tool + Array.from({
      length: 10
    }, (_, i) => line(i + 250)).join(''));
    const result = await f.read('page=latest&limit=50');
    const body = (await result.response.json()) as FixtureResponse;
    expect(result.response.status).toBe(200);
    expect(body.messages.map((m: FixtureMessage) => m.content)).toEqual(Array.from({
      length: 10
    }, (_, i) => `entry-${String(i + 250).padStart(4, '0')}`));
    expect(body.pageInfo.hasOlder).toBe(true);
    const earlier = await f.read(new URLSearchParams({
      page: 'before',
      cursor: body.pageInfo.oldestCursor,
      limit: '50'
    }).toString());
    const prior = (await earlier.response.json()) as FixtureResponse;
    if (earlier.response.ok) {
      expect(prior.messages.length).toBeGreaterThan(0);
    } else {
      expect(earlier.response.status).toBeLessThan(500);
      expect(prior.error).toMatch(/scan_limit_exceeded|history_unavailable|unsupported_pagination/);
      expect(prior.messages ?? []).toEqual([]);
    }
    const again = await f.read(new URLSearchParams({
      page: 'after',
      cursor: body.pageInfo.newestCursor,
      limit: '50'
    }).toString());
    expect(again.response.status).toBe(200);
    expect(((await again.response.json()) as FixtureResponse).messages).toEqual([]);
  } finally {
    await f.server.stop();
    f.broker.close();
  }
}, 15000);
it('opens a session with a long valid session_meta and retains latest messages', async () => {
  const f = await setup();
  try {
    const meta = JSON.stringify({
      timestamp: '2027-01-01T00:00:00Z',
      type: 'session_meta',
      payload: {
        id: session,
        cwd: f.home,
        instructions: 'synthetic instructions '.repeat(4000)
      }
    }) + '\n';
    await writeFile(f.file, meta + Array.from({
      length: 10
    }, (_, i) => line(i + 250)).join(''));
    const result = await f.read('page=latest&limit=50');
    const body = (await result.response.json()) as FixtureResponse;
    expect(result.response.status).toBe(200);
    expect(body.messages.map((m: FixtureMessage) => m.content)).toEqual(Array.from({
      length: 10
    }, (_, i) => `entry-${String(i + 250).padStart(4, '0')}`));
  } finally {
    await f.server.stop();
    f.broker.close();
  }
}, 15000);
