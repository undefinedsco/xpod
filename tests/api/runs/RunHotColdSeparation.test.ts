import { Readable } from 'node:stream';
import type { ServerResponse } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import type { ApiServer, RouteHandler } from '../../../src/api/ApiServer';
import type { AuthenticatedRequest } from '../../../src/api/middleware/AuthMiddleware';
import { InMemoryStore, type StoreContext } from '../../../src/api/chatkit/store';
import { registerRunRoutes } from '../../../src/api/handlers/RunHandler';
import { registerTaskRoutes } from '../../../src/api/handlers/TaskHandler';
import { RunLiveStepBuffer } from '../../../src/api/runs/RunLiveStepBuffer';
import { RunStateCenter } from '../../../src/api/runs/RunStateCenter';
import { XpodRunStepType } from '../../../src/api/runs/schema';
import { TaskMaterializer } from '../../../src/api/tasks/TaskMaterializer';
import { TaskService } from '../../../src/api/tasks/TaskService';
import { establishedUserItem, seedEstablishedChatThread } from '../../helpers/establishedChatThread';

const OWNER = 'https://pod.test/alice/profile/card#me';
const OTHER = 'https://pod.test/bob/profile/card#me';

function makeContext(webId = OWNER): StoreContext {
  return { userId: webId, auth: { type: 'solid', webId } };
}

function makeRouteCaller(routes: Map<string, RouteHandler>) {
  return async (method: string, path: string, webId?: string) => {
    const req = Readable.from([]) as AuthenticatedRequest;
    req.url = path;
    if (webId) {
      req.auth = { type: 'solid', webId };
    }
    let status = 0;
    let body: any;
    const res = {
      set statusCode(code: number) { status = code; },
      get statusCode() { return status; },
      setHeader: vi.fn(),
      writeHead: (code: number) => { status = code; },
      end: (data: string) => { body = JSON.parse(data); },
    } as unknown as ServerResponse;
    const routePath = path.split('?')[0];
    let handler = routes.get(`${method} ${routePath}`);
    let params: Record<string, string> = {};
    if (!handler) {
      // Match /v1/runs/:runId/steps
      const match = /^\/v1\/runs\/([^/]+)\/steps$/.exec(routePath);
      if (match) {
        handler = routes.get(`${method} /v1/runs/:runId/steps`);
        params = { runId: match[1] };
      }
    }
    if (!handler) {
      throw new Error(`No route for ${method} ${routePath}`);
    }
    await handler(req, res, params);
    return { status, body };
  };
}

function createFakeServer(routes: Map<string, RouteHandler>): ApiServer {
  return {
    get: (path: string, handler: RouteHandler) => routes.set(`GET ${path}`, handler),
    post: (path: string, handler: RouteHandler) => routes.set(`POST ${path}`, handler),
    patch: (path: string, handler: RouteHandler) => routes.set(`PATCH ${path}`, handler),
    put: (path: string, handler: RouteHandler) => routes.set(`PUT ${path}`, handler),
    delete: (path: string, handler: RouteHandler) => routes.set(`DELETE ${path}`, handler),
  } as unknown as ApiServer;
}

describe('Run hot/cold separation', () => {
  it('streams 500 text chunks with 0 Pod addRunStep/loadRun calls and writes 1 consolidated TEXT_DELTA at completion while live reads see chunks immediately', async () => {
    const store = new InMemoryStore<StoreContext>();
    const liveStepBuffer = new RunLiveStepBuffer({ completedTtlMs: 30_000 });
    const ctx = makeContext(OWNER);

    const taskService = new TaskService({ store, executeRuns: false });
    const { task } = await taskService.createTask({
      title: 'Hot stream task',
      prompt: 'Stream 500 chunks',
      workspace: 'https://pod.test/alice/',
      runner: 'pi:pi',
      triggerKind: 'interval',
      intervalSeconds: 3600,
      authBinding: {
        id: 'binding-1',
        kind: 'solid-client-credentials',
        webId: OWNER,
        clientId: 'client-1',
        status: 'active',
        createdAt: 1,
      },
    }, ctx);

    const routes = new Map<string, RouteHandler>();
    const server = createFakeServer(routes);
    registerTaskRoutes(server, { taskService, runStore: store, liveStepBuffer });
    registerRunRoutes(server, { runStore: store, liveStepBuffer });
    const call = makeRouteCaller(routes);

    const origLoadRun = store.loadRun.bind(store);
    const origAppendRunStep = store.appendRunStep.bind(store);
    const loadRunStepsSpy = vi.spyOn(store, 'loadRunSteps');
    const loadRunSpy = vi.spyOn(store, 'loadRun');
    const appendRunStepSpy = vi.spyOn(store, 'appendRunStep');

    let activeRunId: string | undefined;
    let liveTaskStepsCount = 0;
    let liveRunStepsText = '';
    let loadRunDuringStream = 0;
    let appendRunStepDuringStream = 0;
    let streaming = false;
    let liveReadCalls = 0;

    loadRunSpy.mockImplementation(async (runId, c) => {
      if (streaming) loadRunDuringStream += 1;
      return origLoadRun(runId, c);
    });
    appendRunStepSpy.mockImplementation(async (step, c) => {
      if (streaming) appendRunStepDuringStream += 1;
      return origAppendRunStep(step, c);
    });

    const CHUNKS = 500;
    const expectedText = Array.from({ length: CHUNKS }, (_, i) => `chunk-${i} `).join('');

    const backend = {
      async *start(input: { runId: string }) {
        activeRunId = input.runId;
        streaming = true;
        for (let i = 0; i < CHUNKS; i += 1) {
          yield { type: 'text' as const, text: `chunk-${i} ` };
          if (i === 249) {
            const beforeLoadSteps = loadRunStepsSpy.mock.calls.length;
            const taskResp = await call('GET', `/api/tasks/steps?id=${encodeURIComponent(input.runId)}`, OWNER);
            const runResp = await call('GET', `/v1/runs/${encodeURIComponent(input.runId)}/steps`, OWNER);
            liveReadCalls = loadRunStepsSpy.mock.calls.length - beforeLoadSteps;
            expect(taskResp.status).toBe(200);
            expect(runResp.status).toBe(200);
            liveTaskStepsCount = taskResp.body.steps.filter((s: any) => s.type === XpodRunStepType.TEXT_DELTA).length;
            liveRunStepsText = runResp.body.steps
              .filter((s: any) => s.type === XpodRunStepType.TEXT_DELTA)
              .map((s: any) => s.message ?? '')
              .join('');

            // Different owner must NOT see alice's hot buffer
            const bobResp = await call('GET', `/api/tasks/steps?id=${encodeURIComponent(input.runId)}`, OTHER);
            expect(bobResp.status).toBe(200);
            expect(bobResp.body.steps.filter((s: any) => s.type === XpodRunStepType.TEXT_DELTA).length).toBe(0);
          }
        }
        streaming = false;
      },
    };

    const materializer = new TaskMaterializer({
      store,
      executionBackend: backend,
      executeRuns: true,
      heartbeatIntervalMs: 0,
      liveStepBuffer,
    });

    const result = await materializer.materialize({ task, context: ctx, trigger: { kind: 'manual' } });
    expect(activeRunId).toBe(result.run.id);

    // Zero Pod calls during active streaming
    expect(loadRunDuringStream).toBe(0);
    expect(appendRunStepDuringStream).toBe(0);
    expect(liveReadCalls).toBe(0);

    // Live reads saw all 250 streamed chunks immediately
    expect(liveTaskStepsCount).toBe(250);
    expect(liveRunStepsText).toBe(Array.from({ length: 250 }, (_, i) => `chunk-${i} `).join(''));

    // Persisted Pod state has exactly 1 consolidated TEXT_DELTA step with the full text
    const persistedSteps = await store.loadRunSteps(result.run.id, ctx);
    const textDeltaSteps = persistedSteps.filter(s => s.type === XpodRunStepType.TEXT_DELTA);
    expect(textDeltaSteps).toHaveLength(1);
    expect(textDeltaSteps[0].message).toBe(expectedText);
    expect(textDeltaSteps[0].data?.delta).toBe(expectedText);

    // After completion, hot buffer still serves consolidated steps cleanly during TTL
    const postResp = await call('GET', `/api/tasks/steps?id=${encodeURIComponent(result.run.id)}`, OWNER);
    const postTextSteps = postResp.body.steps.filter((s: any) => s.type === XpodRunStepType.TEXT_DELTA);
    expect(postTextSteps).toHaveLength(1);
    expect(postTextSteps[0].message).toBe(expectedText);
  });

  it('consolidates RunStateCenter streaming text deltas into 1 Pod write at completion', async () => {
    const store = new InMemoryStore<StoreContext>();
    const liveStepBuffer = new RunLiveStepBuffer();
    const ctx = makeContext(OWNER);

    const thread = await seedEstablishedChatThread(store, ctx, {
      workspace: 'https://pod.test/alice/',
      runtime: { runner: { type: 'pi', protocol: 'pi' } },
      items: [establishedUserItem('chat/default/index.ttl#thread_hot', 0, 'Earlier turn')],
    });
    const userMessage = await store.loadThreadItems({ thread_id: thread.id }, undefined, 10, 'asc', ctx)
      .then(page => page.data[0]);

    let streaming = false;
    let loadRunDuringStream = 0;
    let appendRunStepDuringStream = 0;
    const origLoadRun = store.loadRun.bind(store);
    vi.spyOn(store, 'loadRun').mockImplementation(async (id, c) => {
      if (streaming) loadRunDuringStream += 1;
      return origLoadRun(id, c);
    });
    const origAppend = store.appendRunStep.bind(store);
    vi.spyOn(store, 'appendRunStep').mockImplementation(async (step, c) => {
      if (streaming) appendRunStepDuringStream += 1;
      return origAppend(step, c);
    });

    const CHUNKS = 200;
    const backend = {
      async *start() {
        streaming = true;
        for (let i = 0; i < CHUNKS; i += 1) {
          yield { type: 'text' as const, text: `t${i}-` };
        }
        streaming = false;
      },
    };

    const center = new RunStateCenter({
      store,
      enableAgentRuntime: true,
      executionBackend: backend,
      liveStepBuffer,
    });

    const deltas: string[] = [];
    for await (const event of center.startAgentRun({
      thread,
      userMessage: userMessage as any,
      context: ctx,
      runtimeConfig: { workspace: 'https://pod.test/alice/', runner: { type: 'pi', protocol: 'pi' } },
    })) {
      if (event.type === 'item_updated') deltas.push(event.delta);
    }

    expect(deltas).toHaveLength(CHUNKS);
    expect(loadRunDuringStream).toBe(0);
    expect(appendRunStepDuringStream).toBe(0);

    const [run] = await store.listRuns({}, ctx);
    const steps = await store.loadRunSteps(run.id, ctx);
    const textSteps = steps.filter(s => s.type === XpodRunStepType.TEXT_DELTA);
    expect(textSteps).toHaveLength(1);
    expect(textSteps[0].message).toBe(deltas.join(''));
  });

  it('flushes consolidated TEXT_DELTA before WAITING_INPUT tool_call boundary', async () => {
    const store = new InMemoryStore<StoreContext>();
    const liveStepBuffer = new RunLiveStepBuffer();
    const ctx = makeContext(OWNER);

    const taskService = new TaskService({ store, executeRuns: false });
    const { task } = await taskService.createTask({
      title: 'Tool boundary task',
      prompt: 'Stream then call tool',
      workspace: 'https://pod.test/alice/',
      runner: 'pi:pi',
      triggerKind: 'interval',
      intervalSeconds: 3600,
      authBinding: {
        id: 'binding-2',
        kind: 'solid-client-credentials',
        webId: OWNER,
        clientId: 'client-2',
        status: 'active',
        createdAt: 1,
      },
    }, ctx);

    const backend = {
      async *start() {
        yield { type: 'text' as const, text: 'Hello ' };
        yield { type: 'text' as const, text: 'world!' };
        yield {
          type: 'tool_call' as const,
          requestId: 'req-1',
          name: 'read_file',
          arguments: '{"path":"a.txt"}',
        };
      },
    };

    const materializer = new TaskMaterializer({
      store,
      executionBackend: backend,
      executeRuns: true,
      heartbeatIntervalMs: 0,
      liveStepBuffer,
    });

    const result = await materializer.materialize({ task, context: ctx, trigger: { kind: 'manual' } });
    const steps = await store.loadRunSteps(result.run.id, ctx);
    const textIndex = steps.findIndex(s => s.type === XpodRunStepType.TEXT_DELTA);
    const toolIndex = steps.findIndex(s => s.type === XpodRunStepType.TOOL_CALL);
    expect(textIndex).toBeGreaterThanOrEqual(0);
    expect(toolIndex).toBeGreaterThan(textIndex);
    expect(steps[textIndex].message).toBe('Hello world!');
  });

  it('bounds memory and enforces TTL + owner isolation in RunLiveStepBuffer', () => {
    let now = 1000;
    const buffer = new RunLiveStepBuffer({
      maxRuns: 2,
      maxBytesPerRun: 1024,
      completedTtlMs: 500,
      now: () => now,
    });

    const step = (runId: string, i: number, text: string) => ({
      id: `${runId}#s${i}`,
      runId,
      run: runId,
      type: XpodRunStepType.TEXT_DELTA,
      message: text,
      data: { delta: text, liveBufferOnly: true },
      createdAt: i,
    });

    buffer.append('r1', step('r1', 1, 'a'.repeat(400)), OWNER);
    buffer.append('r1', step('r1', 2, 'b'.repeat(400)), OWNER);
    buffer.append('r1', step('r1', 3, 'c'.repeat(400)), OWNER);
    // Oldest live delta should be dropped to stay within 1024 bytes
    const r1Steps = buffer.get('r1', OWNER)!;
    expect(r1Steps.length).toBeLessThan(3);
    expect(r1Steps[r1Steps.length - 1].message).toBe('c'.repeat(400));

    // Owner isolation
    expect(buffer.get('r1', OTHER)).toBeUndefined();
    expect(buffer.get('r1', undefined)).toBeUndefined();

    // Completed TTL & eviction preference
    buffer.markCompleted('r1');
    buffer.append('r2', step('r2', 1, 'x'), OWNER);
    buffer.append('r3', step('r3', 1, 'y'), OWNER);
    // r1 was completed and should be evicted before active r2
    expect(buffer.get('r1', OWNER)).toBeUndefined();
    expect(buffer.get('r2', OWNER)).toBeDefined();
    expect(buffer.get('r3', OWNER)).toBeDefined();

    buffer.markCompleted('r2');
    now += 501;
    expect(buffer.get('r2', OWNER)).toBeUndefined();
    expect(buffer.get('r3', OWNER)).toBeDefined();
  });
});
