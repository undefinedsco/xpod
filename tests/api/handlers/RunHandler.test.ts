import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { registerRunRoutes } from '../../../src/api/handlers/RunHandler';
import { RunStepType, RunStatus } from '../../../src/api/runs/schema';
import type { ApiServer } from '../../../src/api/ApiServer';
import type { AuthenticatedRequest } from '../../../src/api/middleware/AuthMiddleware';

type CapturedRoute = {
  method: string;
  path: string;
  handler: Function;
};

function createMockServer(): { server: ApiServer; routes: Record<string, CapturedRoute> } {
  const routes: Record<string, CapturedRoute> = {};
  const server = {
    get: vi.fn((path: string, handler: Function) => {
      routes[`GET ${path}`] = { method: 'GET', path, handler };
    }),
    post: vi.fn((path: string, handler: Function) => {
      routes[`POST ${path}`] = { method: 'POST', path, handler };
    }),
  } as unknown as ApiServer;
  return { server, routes };
}

function createRequest(url: string): AuthenticatedRequest {
  const req = new PassThrough() as unknown as AuthenticatedRequest;
  req.url = url;
  req.headers = { host: 'localhost' };
  req.auth = {
    type: 'solid',
    webId: 'http://localhost/alice/profile/card#me',
  } as any;
  return req;
}

function createResponse(): {
  response: any;
  body(): unknown;
} {
  let text = '';
  const response = {
    statusCode: 0,
    headers: {} as Record<string, string>,
    setHeader(name: string, value: string) {
      this.headers[name] = value;
    },
    end(chunk?: string) {
      text += chunk ?? '';
    },
  };
  return {
    response,
    body: () => JSON.parse(text),
  };
}

const LOCAL_RUN_ID = 'task/default/2026/11/26/runs.ttl#run_local';
const REFERENCE = 'tool_recovery_0123456789abcdef0123456789abcdef';

function localRun(overrides: Record<string, unknown> = {}) {
  return {
    id: LOCAL_RUN_ID,
    thread: 'http://localhost/alice/.data/task/default/index.ttl#thread_1',
    workspace: 'http://localhost/alice/work/',
    status: RunStatus.WAITING_INPUT,
    deliveryState: 'accepted',
    executionDeviceId: 'device-1',
    runner: 'pi:pi',
    createdAt: 100,
    updatedAt: 101,
    ...overrides,
  };
}

function toolRecoveryHandler(options: {
  open?: (input: { runId: string; webId: string; podIri: string }) => Promise<unknown>;
  list?: () => unknown;
  decide?: () => unknown;
}) {
  const { server, routes } = createMockServer();
  const list = vi.fn(options.list ?? (async () => [{ reference: REFERENCE, status: 'live' }]));
  const decide = vi.fn(options.decide ?? (async () => 'delivered'));
  const open = vi.fn(options.open ?? (async () => ({ run: localRun(), list, decide })));
  // The route must never read the Pod with the browser DPoP context; a runStore that would fail
  // loudly proves the tool-recovery path does not call it.
  const runStore = {
    loadRun: vi.fn(async () => { throw new Error('The browser DPoP context must not read the Pod'); }),
    getPodBaseUrl: vi.fn(async () => { throw new Error('The browser DPoP context must not open the Pod'); }),
  };
  registerRunRoutes(server, {
    runStore: runStore as never,
    toolRecovery: { open } as never,
  });
  return { server, routes, open, list, decide, runStore };
}

function solidAuth(overrides: Record<string, unknown> = {}) {
  return {
    type: 'solid',
    webId: 'http://localhost/alice/profile/card#me',
    requestedPodUrl: 'http://localhost/alice/',
    ...overrides,
  } as any;
}

function podBoundRequest(url: string, auth: any = solidAuth()): AuthenticatedRequest {
  const req = createRequest(url);
  req.auth = auth;
  return req;
}

function bodyRequest(url: string, body: unknown, auth: any = solidAuth()): AuthenticatedRequest {
  const req = podBoundRequest(url, auth);
  req.push(JSON.stringify(body));
  req.push(null);
  return req;
}

describe('RunHandler tool recovery', () => {
  it('opens the exact owner/Pod selection and lists only opaque references of an accepted local pi Run', async () => {
    const { routes, open, list, decide, runStore } = toolRecoveryHandler({});
    const { response, body } = createResponse();
    await routes['GET /v1/runs/:runId/tool-recovery'].handler(
      podBoundRequest(`/v1/runs/${encodeURIComponent(LOCAL_RUN_ID)}/tool-recovery`),
      response,
      { runId: encodeURIComponent(LOCAL_RUN_ID) },
    );
    expect(response.statusCode).toBe(200);
    expect(body()).toEqual({ recoveries: [{ reference: REFERENCE, status: 'live' }] });
    // The browser DPoP credential only names the principal and the selected Pod. The device entry
    // resolves the enrolled scope and reads the Run with its own authorized context.
    expect(open).toHaveBeenCalledWith({
      runId: LOCAL_RUN_ID,
      webId: 'http://localhost/alice/profile/card#me',
      podIri: 'http://localhost/alice/',
    });
    expect(runStore.getPodBaseUrl).not.toHaveBeenCalled();
    expect(runStore.loadRun).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledWith();
    expect(decide).not.toHaveBeenCalled();
    expect(response.headers['Cache-Control']).toBe('no-store');
  });

  it('refuses gateway keys, internal invocations and an unselected Pod without opening the device', async () => {
    const refused = [
      solidAuth({ viaGatewayApiKey: true, gatewayKeyId: 'key' }),
      solidAuth({ internalInvocation: true }),
      solidAuth({ requestedPodUrl: undefined }),
      { type: 'node', nodeId: 'node' },
    ];
    for (const auth of refused) {
      const { routes, open, list, decide, runStore } = toolRecoveryHandler({});
      const { response, body } = createResponse();
      await routes['GET /v1/runs/:runId/tool-recovery'].handler(
        podBoundRequest(`/v1/runs/${encodeURIComponent(LOCAL_RUN_ID)}/tool-recovery`, auth),
        response,
        { runId: encodeURIComponent(LOCAL_RUN_ID) },
      );
      expect(response.statusCode).toBe(403);
      expect(body()).toEqual({ error: expect.any(String) });
      expect(open).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
      expect(decide).not.toHaveBeenCalled();
      expect(runStore.getPodBaseUrl).not.toHaveBeenCalled();
      expect(runStore.loadRun).not.toHaveBeenCalled();
    }
  });

  it('answers 404 when no enrolled device binding covers the owner, Pod and Run', async () => {
    const { routes, open, list, decide } = toolRecoveryHandler({ open: async () => undefined });
    const { response, body } = createResponse();
    await routes['GET /v1/runs/:runId/tool-recovery'].handler(
      podBoundRequest(`/v1/runs/${encodeURIComponent(LOCAL_RUN_ID)}/tool-recovery`),
      response,
      { runId: encodeURIComponent(LOCAL_RUN_ID) },
    );
    expect(response.statusCode).toBe(404);
    expect(body()).toEqual({ error: 'No local tool recovery is available for this Run' });
    expect(open).toHaveBeenCalledTimes(1);
    expect(list).not.toHaveBeenCalled();
    expect(decide).not.toHaveBeenCalled();
  });

  it('decides only a bounded reference with confirm, retry or abandon and rejects native ids before opening', async () => {
    const { routes, open, decide } = toolRecoveryHandler({});
    const { response, body } = createResponse();
    await routes['POST /v1/runs/:runId/tool-recovery'].handler(
      bodyRequest(`/v1/runs/${encodeURIComponent(LOCAL_RUN_ID)}/tool-recovery`, {
        reference: REFERENCE, action: 'retry', note: 'safe to run again',
      }),
      response,
      { runId: encodeURIComponent(LOCAL_RUN_ID) },
    );
    expect(response.statusCode).toBe(200);
    expect(body()).toEqual({ status: 'delivered' });
    expect(open).toHaveBeenCalledWith({
      runId: LOCAL_RUN_ID,
      webId: 'http://localhost/alice/profile/card#me',
      podIri: 'http://localhost/alice/',
    });
    expect(decide).toHaveBeenCalledWith(REFERENCE, { action: 'retry', note: 'safe to run again' });

    for (const invalid of [
      { reference: REFERENCE, action: 'retry', taskId: '42' },
      { reference: REFERENCE, action: 'retry', runId: LOCAL_RUN_ID },
      { reference: 'task/secret', action: 'retry' },
      { reference: REFERENCE, action: 'execute' },
      { reference: REFERENCE, action: 'retry', note: 'x'.repeat(1025) },
    ]) {
      open.mockClear();
      decide.mockClear();
      const rejected = createResponse();
      await routes['POST /v1/runs/:runId/tool-recovery'].handler(
        bodyRequest(`/v1/runs/${encodeURIComponent(LOCAL_RUN_ID)}/tool-recovery`, invalid),
        rejected.response,
        { runId: encodeURIComponent(LOCAL_RUN_ID) },
      );
      expect(rejected.response.statusCode).toBe(400);
      // The first route write is validated before any device read or signal.
      expect(open).not.toHaveBeenCalled();
      expect(decide).not.toHaveBeenCalled();
    }
  });

  it('reports closed and stale decisions as a conflict without claiming a new effect', async () => {
    for (const status of ['closed', 'stale'] as const) {
      const { routes } = toolRecoveryHandler({ decide: async () => status });
      const { response, body } = createResponse();
      await routes['POST /v1/runs/:runId/tool-recovery'].handler(
        bodyRequest(`/v1/runs/${encodeURIComponent(LOCAL_RUN_ID)}/tool-recovery`, {
          reference: REFERENCE, action: 'abandon',
        }),
        response,
        { runId: encodeURIComponent(LOCAL_RUN_ID) },
      );
      expect(response.statusCode).toBe(409);
      expect(body()).toEqual({ status });
    }
  });
});

describe('RunHandler', () => {
  it('lists Runs with URI filters from RunStore', async () => {
    const { server, routes } = createMockServer();
    const runId = 'task/default/2026/05/18/runs.ttl#run_1';
    const runStore = {
      listRuns: vi.fn(async () => [{
        id: runId,
        thread: 'http://localhost/alice/.data/chat/default/index.ttl#thread_1',
        workspace: 'file://localhost/tmp/xpod',
        status: RunStatus.COMPLETED,
        runner: 'pi:pi',
        createdAt: 100,
        updatedAt: 101,
      }]),
      loadRun: vi.fn(),
      loadRunSteps: vi.fn(),
      startClaimedRun: vi.fn(),
      finishOwnedRun: vi.fn(),
      saveRun: vi.fn(async () => {}),
      appendRunStep: vi.fn(async () => {}),
    };
    registerRunRoutes(server, { runStore });

    const { response, body } = createResponse();
    await routes['GET /v1/runs'].handler(
      createRequest('/v1/runs?commandKind=task&status=completed&workspace=file%3A%2F%2Flocalhost%2Ftmp%2Fxpod&limit=5'),
      response,
      {},
    );

    expect(response.statusCode).toBe(200);
    expect(runStore.listRuns).toHaveBeenCalledWith({
      task: undefined,
      thread: undefined,
      workspace: 'file://localhost/tmp/xpod',
      status: RunStatus.COMPLETED,
      limit: undefined,
    }, expect.objectContaining({
      userId: 'http://localhost/alice/profile/card#me',
    }));
    expect(body()).toEqual({
      runs: [{
        id: runId,
        thread: 'http://localhost/alice/.data/chat/default/index.ttl#thread_1',
        workspace: 'file://localhost/tmp/xpod',
        commandKind: 'task',
        surfaceId: 'default',
        status: RunStatus.COMPLETED,
        runner: 'pi:pi',
        createdAt: 100,
        updatedAt: 101,
      }],
    });
  });

  it('loads Run steps by run id', async () => {
    const { server, routes } = createMockServer();
    const runId = 'chat/default/2026/05/18/runs.ttl#run_1';
    const stepId = 'chat/default/2026/05/18/runs.ttl#step_1';
    const runStore = {
      listRuns: vi.fn(),
      loadRun: vi.fn(),
      loadRunSteps: vi.fn(async () => [{
        id: stepId,
        runId,
        run: 'http://localhost/alice/.data/chat/default/2026/05/18/runs.ttl#run_1',
        type: RunStepType.STARTED,
        message: 'Run started',
        createdAt: 100,
      }]),
      startClaimedRun: vi.fn(),
      finishOwnedRun: vi.fn(),
      saveRun: vi.fn(async () => {}),
      appendRunStep: vi.fn(async () => {}),
    };
    registerRunRoutes(server, { runStore });

    const { response, body } = createResponse();
    await routes['GET /v1/runs/:runId/steps'].handler(
      createRequest('/v1/runs/' + encodeURIComponent(runId) + '/steps'),
      response,
      { runId: encodeURIComponent(runId) },
    );

    expect(response.statusCode).toBe(200);
    expect(runStore.loadRunSteps).toHaveBeenCalledWith(runId, expect.objectContaining({
      userId: 'http://localhost/alice/profile/card#me',
    }));
    expect(body()).toEqual({
      steps: [{
        id: stepId,
        commandKind: 'chat',
        surfaceId: 'default',
        runId,
        run: 'http://localhost/alice/.data/chat/default/2026/05/18/runs.ttl#run_1',
        type: RunStepType.STARTED,
        message: 'Run started',
        createdAt: 100,
      }],
    });
  });

  it('requests cancellation for a queued Run and appends a cancellation step', async () => {
    const { server, routes } = createMockServer();
    const runId = 'chat/default/2026/05/18/runs.ttl#run_1';
    const savedRuns: any[] = [];
    const savedSteps: any[] = [];
    const runStore = {
      listRuns: vi.fn(),
      loadRun: vi.fn(async () => ({
        id: runId,
        thread: 'http://localhost/alice/.data/chat/default/index.ttl#thread_1',
        workspace: 'file://localhost/tmp/xpod',
        status: RunStatus.QUEUED,
        runner: 'pi:pi',
        createdAt: 100,
        updatedAt: 101,
      })),
      loadRunSteps: vi.fn(),
      startClaimedRun: vi.fn(),
      finishOwnedRun: vi.fn(),
      saveRun: vi.fn(async (run) => {
        savedRuns.push(run);
      }),
      appendRunStep: vi.fn(async (step) => {
        savedSteps.push(step);
      }),
    };
    registerRunRoutes(server, { runStore });

    const { response, body } = createResponse();
    await routes['POST /v1/runs/:runId/cancel'].handler(
      createRequest('/v1/runs/' + encodeURIComponent(runId) + '/cancel'),
      response,
      { runId: encodeURIComponent(runId) },
    );

    expect(response.statusCode).toBe(200);
    expect(savedRuns[0]).toMatchObject({
      id: runId,
      status: RunStatus.CANCELLED,
      cancelRequestedAt: expect.any(Number),
      completedAt: expect.any(Number),
    });
    expect(savedSteps[0]).toMatchObject({
      runId,
      type: RunStepType.CANCEL_REQUESTED,
      message: 'Run cancellation requested',
    });
    expect(body()).toEqual({
      run: expect.objectContaining({
        id: runId,
        status: RunStatus.CANCELLED,
      }),
    });
  });
});

it('reads model evidence through the committed Run entry and never falls back to cache', async () => {
  const { server, routes } = createMockServer();
  const runStore = { loadRun: vi.fn(), loadCommittedRun: vi.fn(async () => localRun({ executionProjection: { version: 2 } })) };
  registerRunRoutes(server, { runStore: runStore as never });
  const result = createResponse();
  await routes['GET /v1/runs/:runId'].handler(createRequest('/v1/runs/id?committed=true'), result.response, { runId: LOCAL_RUN_ID });
  expect(runStore.loadCommittedRun).toHaveBeenCalledOnce();
  expect(runStore.loadRun).not.toHaveBeenCalled();
  expect(result.response.headers['Cache-Control']).toBe('no-store');
  expect(result.body()).toMatchObject({ run: { executionProjection: { version: 2 } } });
  const unavailable = createResponse();
  registerRunRoutes(server, { runStore: { loadRun: runStore.loadRun } as never });
  await routes['GET /v1/runs/:runId'].handler(createRequest('/v1/runs/id?committed=true'), unavailable.response, { runId: LOCAL_RUN_ID });
  expect(unavailable.response.statusCode).toBe(404);
  expect(runStore.loadRun).not.toHaveBeenCalled();
});
