import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BaseLogger,
  resetInternalLoggerFactory,
  setGlobalLoggerFactory,
  type Logger,
  type LogLevel,
} from 'global-logger-factory';

import { AiGatewayService, type GatewayCredentialStore } from '../../../src/api/ai-gateway/AiGatewayService';
import { registerAiGatewayRoutes } from '../../../src/api/handlers/AiGatewayHandler';
import { ChatCompletionsFrontend, MessagesFrontend } from '../../../src/api/ai-gateway/protocol';
import { GatewayProtocolError } from '../../../src/api/ai-gateway/errors';
import { createDefaultProviderRegistry } from '../../../src/api/ai-gateway/providers/ProviderRegistry';
import { ProviderRuntimeRegistry } from '../../../src/api/ai-gateway/providers/ProviderRuntimeRegistry';
import { InMemorySessionAffinityStore } from '../../../src/api/ai-gateway/routing/InMemorySessionAffinityStore';
import { ModelRouter } from '../../../src/api/ai-gateway/routing/ModelRouter';
import { encodePlaintextCredential } from '../../../src/api/ai-gateway/credentials/PlaintextCredentialPayload';
import { DeploymentBuiltinConnection } from '../../../src/api/ai-gateway/builtin/DeploymentBuiltinConnection';
import type { GatewayEvent } from '../../../src/api/ai-gateway/types';
import type { AuthenticatedRequest } from '../../../src/api/middleware/AuthMiddleware';
import type { ApiServer } from '../../../src/api/ApiServer';

const WEB_ID = 'https://id.example/alice/profile/card#me';
const OTHER_WEB_ID = 'https://id.example/bob/profile/card#me';

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

async function eventually(assertion: () => void, options: { timeoutMs?: number; intervalMs?: number } = {}): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 1_000;
  const intervalMs = options.intervalMs ?? 5;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() <= deadline) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  throw lastError;
}

interface CapturedLog {
  level: LogLevel;
  message: string;
}

class CapturingLogger extends BaseLogger {
  public constructor(private readonly entries: CapturedLog[]) {
    super();
  }

  public log(level: LogLevel, message: string): Logger {
    this.entries.push({ level, message });
    return this;
  }
}

/** Routes handler logging into an array so tests can assert the emitted lines. */
function captureLogs(): CapturedLog[] {
  const entries: CapturedLog[] = [];
  setGlobalLoggerFactory({ createLogger: () => new CapturingLogger(entries) });
  return entries;
}

function secretPayload(apiKey: string): string {
  return encodePlaintextCredential({ type: 'apiKey', apiKey });
}

function request(path: string, body?: unknown, auth: AuthenticatedRequest['auth'] = {
  type: 'solid',
  webId: WEB_ID,
  scopes: ['models:read', 'inference:write'],
}, headers: Record<string, string> = {}): AuthenticatedRequest {
  const req = new PassThrough() as PassThrough & AuthenticatedRequest;
  req.method = body === undefined ? 'GET' : 'POST';
  req.url = path;
  req.headers = { host: 'localhost', ...headers };
  req.auth = auth;
  if (body !== undefined) {
    req.end(typeof body === 'string' ? body : JSON.stringify(body));
  } else {
    req.end();
  }
  return req;
}

interface HeaderMutation {
  name: string;
  value: string;
  /** How many body chunks had been written when the header was set. */
  writeCount: number;
}

type TestResponse = EventEmitter & {
  statusCode: number;
  headers: Record<string, string>;
  headerMutations: HeaderMutation[];
  headersSent: boolean;
  chunks: string[];
  ended: boolean;
  writableEnded: boolean;
  destroyed: boolean;
  writeCount: number;
  body?: string;
  setHeader(name: string, value: string): void;
  write(chunk: unknown): boolean;
  end(payload?: unknown): void;
};

/** Mirrors Node's rejection of header values that it cannot put on the wire. */
function validHeaderValue(value: string): boolean {
  return !/[\u0000-\u0008\u000a-\u001f\u007f]/u.test(value);
}

function response(options: { backpressureOnWrite?: number } = {}): TestResponse {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    statusCode: 0,
    headers: {} as Record<string, string>,
    headerMutations: [] as HeaderMutation[],
    headersSent: false,
    chunks: [] as string[],
    ended: false,
    writableEnded: false,
    destroyed: false,
    writeCount: 0,
    body: undefined as string | undefined,
    setHeader(name: string, value: string) {
      if (this.headersSent) {
        throw new Error('ERR_HTTP_HEADERS_SENT: Cannot set headers after they are sent to the client');
      }
      if (!validHeaderValue(value)) {
        throw new TypeError('Invalid character in header content');
      }
      this.headerMutations.push({ name, value, writeCount: this.writeCount });
      this.headers[name.toLowerCase()] = value;
    },
    write(chunk: unknown) {
      this.headersSent = true;
      this.writeCount += 1;
      this.chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
      return this.writeCount !== options.backpressureOnWrite;
    },
    end(payload?: unknown) {
      if (payload !== undefined) {
        this.write(payload);
      }
      this.headersSent = true;
      this.ended = true;
      this.writableEnded = true;
      this.body = this.chunks.join('');
    },
  }) as TestResponse;
}

function createServer(): { server: ApiServer; routes: Record<string, Function> } {
  const routes: Record<string, Function> = {};
  return {
    routes,
    server: {
      post: vi.fn((path: string, handler: Function) => { routes[`POST ${path}`] = handler; }),
      get: vi.fn((path: string, handler: Function) => { routes[`GET ${path}`] = handler; }),
    } as unknown as ApiServer,
  };
}

function delayedEventStream(events: GatewayEvent[], onAbort?: () => void): AsyncIterable<GatewayEvent> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        yield event;
      }
    },
  };
}

function createFixture(options: {
  events?: GatewayEvent[];
  otherWebIdCredential?: boolean;
  firstProviderFails?: boolean;
  failAfterFirstEvent?: boolean;
  includeDeepSeek?: boolean;
  onAbort?: () => void;
  acceptanceEndpointsEnabled?: boolean;
  builtin?: boolean;
  podListFailure?: Error;
} = {}) {
  const registry = createDefaultProviderRegistry();
  const events = options.events ?? [
    { type: 'response.started', id: 'resp_1' },
    { type: 'text.delta', text: 'hel' },
    { type: 'text.delta', text: 'lo' },
    { type: 'usage', usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 } },
    { type: 'response.completed', finishReason: 'stop' },
  ] satisfies GatewayEvent[];
  const credentials = [
    {
      id: 'cred_openai',
      credentialIri: 'https://pod.example/settings/credentials.ttl#openai',
      provider: 'openai',
      authMode: 'apiKey' as const,
      enabled: true,
      models: ['gpt-5'],
      health: 'healthy' as const,
      quota: { status: 'available' as const },
      storageMode: 'plaintext-v1' as const,
      secretPayload: secretPayload('sk-primary'),
      runtimeCredential: { baseUrl: 'https://api.openai.com/v1' },
    },
    ...(options.firstProviderFails ? [{
      id: 'cred_openai_backup',
      credentialIri: 'https://pod.example/settings/credentials.ttl#openai_backup',
      provider: 'openai',
      authMode: 'apiKey' as const,
      enabled: true,
      priority: 200,
      models: ['gpt-5'],
      health: 'healthy' as const,
      quota: { status: 'available' as const },
      storageMode: 'plaintext-v1' as const,
      secretPayload: secretPayload('sk-backup'),
      runtimeCredential: { baseUrl: 'https://api.openai.com/v1' },
    }] : []),
    ...(options.includeDeepSeek ? [{
      id: 'cred_deepseek',
      credentialIri: 'https://pod.example/settings/credentials.ttl#deepseek',
      provider: 'deepseek',
      authMode: 'apiKey' as const,
      enabled: true,
      models: ['deepseek-chat'],
      health: 'healthy' as const,
      quota: { status: 'available' as const },
      storageMode: 'plaintext-v1' as const,
      secretPayload: secretPayload('sk-primary'),
    }] : []),
  ];
  const otherCredentials = options.otherWebIdCredential ? [{
    id: 'cred_other',
    credentialIri: 'https://pod.example/bob/settings/credentials.ttl#openai',
    provider: 'openai',
    authMode: 'apiKey' as const,
    enabled: true,
    models: ['gpt-5'],
    health: 'healthy' as const,
    quota: { status: 'available' as const },
    storageMode: 'plaintext-v1' as const,
    secretPayload: secretPayload('sk-other'),
  }] : [];
  const store: GatewayCredentialStore = {
    listCredentials: vi.fn(async({ webId }) => {
      if (options.podListFailure) throw options.podListFailure;
      return webId === WEB_ID ? credentials : otherCredentials;
    }),
    recordSuccess: vi.fn(async() => {}),
    recordFailure: vi.fn(async() => {}),
  };
  const runtime = {
    provider: 'openai',
    execute: vi.fn((input: any) => {
      if (input.signal) {
        input.signal.addEventListener('abort', () => options.onAbort?.(), { once: true });
      }
      if (options.firstProviderFails && input.apiKey === 'sk-primary') {
        throw Object.assign(new Error('rate limited'), { status: 429 });
      }
      if (options.failAfterFirstEvent) {
        return delayedEventStream([
          { type: 'response.started', id: 'resp_1' },
          { type: 'text.delta', text: 'partial' },
        ], options.onAbort);
      }
      return delayedEventStream(events, options.onAbort);
    }),
  };
  if (options.failAfterFirstEvent) {
    runtime.execute = vi.fn((input: any): AsyncIterable<GatewayEvent> => ({
      async *[Symbol.asyncIterator]() {
        if (input.signal) {
          input.signal.addEventListener('abort', () => options.onAbort?.(), { once: true });
        }
        yield { type: 'response.started', id: 'resp_1' } satisfies GatewayEvent;
        throw Object.assign(new Error('upstream reset'), { status: 502 });
      },
    }));
  }
  const runtimes = {
    get: vi.fn(() => runtime),
  } as unknown as ProviderRuntimeRegistry;
  const builtinFetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    Response.json({ id: 'builtin', object: 'response', choices: [] }));
  const service = new AiGatewayService({
    deployment: options.builtin ? 'cloud' : 'local',
    registry,
    router: new ModelRouter({
      registry,
      affinityStore: new InMemorySessionAffinityStore({ secret: '0123456789abcdef0123456789abcdef' }),
      credentials: store.listCredentials,
      selectionRepository: {
        listActiveSelections: async({ webId }: { webId: string }) => webId === WEB_ID ? [{
          provider: 'openai',
          models: [{ id: 'openai.ttl#gpt-5', modelType: 'chat', status: 'active' }],
          version: 'test:openai',
        }] : [],
      },
    }),
    credentials: store,
    vault: {
      seal: vi.fn(),
      rewrap: vi.fn(),
      open: vi.fn(async () => { throw new Error('plaintext credential should bypass vault'); }),
    },
    runtimes,
    ...(options.builtin ? {
      builtin: new DeploymentBuiltinConnection(
        { apiBase: 'http://ai-gateway/v1', apiKey: 'deployment-key-SENTINEL', modelMap: {} },
        { fetch: builtinFetch as never },
      ),
    } : {}),
  });
  const { server, routes } = createServer();
  registerAiGatewayRoutes(server, {
    service,
    acceptanceEndpointsEnabled: options.acceptanceEndpointsEnabled,
  });
  return { routes, service, store, runtime, runtimes, builtinFetch };
}

async function callRoute(routes: Record<string, Function>, methodAndPath: string, req: AuthenticatedRequest): Promise<any> {
  const res = response();
  await routes[methodAndPath](req, res, {});
  return res;
}

describe('AiGatewayHandler task failure diagnostics', () => {
  const session = 'controlled-task-correlation';
  const sessionHeaders = { 'x-opencode-session': session };
  const hash = createHash('sha256').update(session).digest('hex');
  const receipts = (logs: CapturedLog[]) => logs.filter(entry => entry.level === 'error')
    .map(entry => { try { return JSON.parse(entry.message); } catch { return undefined; } })
    .filter(entry => entry?.event === 'xpod.task-gateway-diagnostic');

  afterEach(() => resetInternalLoggerFactory());

  it.each([
    ['/v1/chat/completions', 'chat_completions'],
    ['/v1/responses', 'responses'],
    ['/v1/messages', 'anthropic_messages'],
  ])('records actual caller status separately from structured underlying status for %s', async (path, route) => {
    const logs = captureLogs();
    const { routes, service } = createFixture();
    vi.spyOn(service, 'complete').mockRejectedValue(new GatewayProtocolError('private upstream prose sk-do-not-log', {
      code: 'provider_error', status: 502,
      cause: Object.assign(new Error('private cause'), { status: 429 }),
      details: { apiKey: 'private-key', args: 'private-args' },
    }));
    const res = await callRoute(routes, `POST ${path}`, request(path, {
      model: 'private-model', messages: [{ role: 'user', content: 'private prompt' }],
    }, undefined, { ...sessionHeaders, authorization: 'Bearer private-token' }));
    expect(res.statusCode).toBe(502);
    expect(receipts(logs)).toEqual([{
      event: 'xpod.task-gateway-diagnostic', schemaVersion: 1, scope: 'session', correlationHash: hash, route,
      callerHTTPstatus: 502, code: 'provider_error', underlyingErrorStatus: 429,
      streamOpen: false, durationMs: expect.any(Number),
    }]);
    const line = JSON.stringify(receipts(logs));
    for (const privateValue of [session, 'private upstream', 'private cause', 'private-key', 'private-args', 'private-token', 'private-model', 'private prompt']) {
      expect(line).not.toContain(privateValue);
    }
  });

  it('records SSE internal failure as caller HTTP200 without changing the error/DONE response', async () => {
    const logs = captureLogs();
    const { routes } = createFixture({ failAfterFirstEvent: true });
    const res = await callRoute(routes, 'POST /v1/chat/completions', request('/v1/chat/completions', {
      model: 'gpt-5', stream: true, messages: [{ role: 'user', content: 'hi' }],
    }, undefined, sessionHeaders));
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('"error"');
    expect(res.body.trim().endsWith('data: [DONE]')).toBe(true);
    expect(receipts(logs)).toEqual([{
      event: 'xpod.task-gateway-diagnostic', schemaVersion: 1, scope: 'session', correlationHash: hash, route: 'chat_completions',
      callerHTTPstatus: 200, code: 'internal_error', underlyingErrorStatus: 502,
      streamOpen: true, durationMs: expect.any(Number),
    }]);
    expect(res.listenerCount('close')).toBe(0);
  });

  it('hashes valid session metadata even when body validation fails first', async () => {
    const logs = captureLogs();
    const { routes } = createFixture();
    const res = await callRoute(routes, 'POST /v1/chat/completions', request('/v1/chat/completions', '{bad', undefined, sessionHeaders));
    expect(res.statusCode).toBe(400);
    expect(receipts(logs)).toEqual([expect.objectContaining({ correlationHash: hash, callerHTTPstatus: 400, code: 'invalid_request', streamOpen: false })]);
  });

  it('records a closed stream without retaining lifecycle listeners', async () => {
    const logs = captureLogs();
    const { routes } = createFixture();
    const res = response();
    const pending = routes['POST /v1/chat/completions'](request('/v1/chat/completions', {
      model: 'gpt-5', stream: true, messages: [{ role: 'user', content: 'hi' }],
    }, undefined, sessionHeaders), res, {});
    await eventually(() => expect(res.writeCount).toBe(1));
    res.emit('close');
    await pending;
    expect(receipts(logs)).toEqual([expect.objectContaining({
      callerHTTPstatus: 200, code: 'internal_error', streamOpen: true,
    })]);
    expect(res.listenerCount('close')).toBe(0);
    expect(res.listenerCount('drain')).toBe(0);
  });

  it('bounds diagnostics even for forged structured error fields', async () => {
    const logs = captureLogs();
    const { routes, service } = createFixture();
    const error = new GatewayProtocolError('private message', { status: 500 });
    Object.assign(error, { code: 'private-code', cause: { status: Infinity, apiKey: 'private-key' } });
    vi.spyOn(service, 'complete').mockRejectedValue(error);
    await callRoute(routes, 'POST /v1/chat/completions', request('/v1/chat/completions', { model: 'gpt-5' }, undefined, sessionHeaders));
    const receipt = receipts(logs)[0];
    expect(receipt).toMatchObject({ code: 'internal_error', underlyingErrorStatus: 500 });
    expect(Number.isInteger(receipt.durationMs)).toBe(true);
    expect(receipt.durationMs).toBeGreaterThanOrEqual(0);
    expect(receipt.durationMs).toBeLessThanOrEqual(2_147_483_647);
    expect(JSON.stringify(receipt)).not.toContain('private');
  });

  it('keeps diagnostic logger failures out of response and cleanup behavior', async () => {
    class ThrowingDiagnosticLogger extends CapturingLogger {
      public override log(level: LogLevel, message: string): Logger {
        if (level === 'error') throw new Error('diagnostic sink unavailable');
        return super.log(level, message);
      }
    }
    setGlobalLoggerFactory({ createLogger: () => new ThrowingDiagnosticLogger([]) });
    const { routes, service } = createFixture();
    vi.spyOn(service, 'complete').mockRejectedValue(Object.assign(new Error('upstream failure'), { status: 503 }));
    const res = await callRoute(routes, 'POST /v1/chat/completions', request('/v1/chat/completions', { model: 'gpt-5' }, undefined, sessionHeaders));
    expect(res.statusCode).toBe(503);
    expect(res.writeCount).toBe(1);
    expect(JSON.parse(res.body).error.code).toBe('internal_error');
    expect(res.listenerCount('close')).toBe(0);
  });

  it.each([false, true])('does not emit a failure receipt on success (stream=%s)', async stream => {
    const logs = captureLogs();
    const { routes } = createFixture();
    const res = await callRoute(routes, 'POST /v1/chat/completions', request('/v1/chat/completions', {
      model: 'gpt-5', stream, messages: [{ role: 'user', content: 'hi' }],
    }, undefined, sessionHeaders));
    expect(res.statusCode).toBe(200);
    expect(receipts(logs)).toEqual([]);
  });

  it('does not emit a receipt for ordinary failed Chat without session metadata', async () => {
    const logs = captureLogs();
    const { routes, service } = createFixture();
    vi.spyOn(service, 'complete').mockRejectedValue(Object.assign(new Error('plain failure'), { status: 503 }));
    const res = await callRoute(routes, 'POST /v1/chat/completions', request('/v1/chat/completions', { model: 'gpt-5' }));
    expect(res.statusCode).toBe(503);
    expect(receipts(logs)).toEqual([]);
  });

  it.each(['a'.repeat(257), 'private\nheader', 'one, two', ''])('does not hash malformed session metadata', async value => {
    const logs = captureLogs();
    const { routes } = createFixture();
    const req = request('/v1/chat/completions', { model: 'gpt-5' }, undefined, { 'x-opencode-session': value });
    const res = await callRoute(routes, 'POST /v1/chat/completions', req);
    expect(res.statusCode).toBe(400);
    expect(receipts(logs)).toEqual([]);
  });

  it('does not hash duplicate session headers or infer status from free-form prose', async () => {
    const logs = captureLogs();
    const { routes, service } = createFixture();
    const duplicate = request('/v1/chat/completions', { model: 'gpt-5' }, undefined, sessionHeaders);
    duplicate.rawHeaders = ['x-opencode-session', session, 'X-OpenCode-Session', 'private-other'];
    expect((await callRoute(routes, 'POST /v1/chat/completions', duplicate)).statusCode).toBe(400);
    expect(receipts(logs)).toEqual([]);
    vi.spyOn(service, 'complete').mockRejectedValue(new Error('HTTP 429 apiKey=private-error'));
    await callRoute(routes, 'POST /v1/chat/completions', request('/v1/chat/completions', { model: 'gpt-5' }, undefined, sessionHeaders));
    expect(receipts(logs)).toEqual([expect.objectContaining({ callerHTTPstatus: 500, code: 'internal_error' })]);
    expect(receipts(logs)[0]).not.toHaveProperty('underlyingErrorStatus');
    expect(JSON.stringify(receipts(logs))).not.toContain('private-error');
  });
});

describe('AiGatewayHandler deployment built-ins', () => {
  afterEach(() => resetInternalLoggerFactory());

  it.each([
    { method: 'GET', path: '/v1/models', scope: 'models:read', granted: 'inference:write', body: undefined },
    { method: 'POST', path: '/v1/chat/completions', scope: 'inference:write', granted: 'models:read',
      body: { model: 'linx-lite', messages: [{ role: 'user', content: 'hello' }] } },
  ])('requires $scope before serving a deployment model at $path', async ({ method, path, scope, granted, body }) => {
    const { routes, builtinFetch, runtime } = createFixture({ builtin: true });
    const res = await callRoute(routes, `${method} ${path}`, request(path, body, {
      type: 'solid', webId: WEB_ID, scopes: [granted],
    }));

    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).error).toMatchObject({ code: 'invalid_request', details: { scope } });
    expect(builtinFetch).not.toHaveBeenCalled();
    expect(runtime.execute).not.toHaveBeenCalled();
  });

  it('serves /v1/models for a verified DPoP caller whose Pod is unreadable', async () => {
    const { routes } = createFixture({
      builtin: true,
      podListFailure: Object.assign(new Error('fetch failed https://pod.example/alice/?token=SENTINEL'), { code: 'ENOTFOUND' }),
    });
    const res = await callRoute(routes, 'GET /v1/models', request('/v1/models', undefined, {
      type: 'solid', webId: WEB_ID, tokenType: 'DPoP', accessToken: 'dpop-token', dpopProof: 'proof',
    }));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).data.map((model: any) => `${model.id}:${model.owned_by}`)).toEqual([
      'linx:xpod-builtin', 'linx-lite:xpod-builtin',
    ]);
  });

  it.each([
    ['/v1/chat/completions', { messages: [{ role: 'user', content: 'hello' }] }],
    ['/v1/responses', { input: 'hello' }],
  ])('completes %s JSON on the deployment route without the Pod router', async (path, body) => {
    const { routes, runtime, builtinFetch } = createFixture({ builtin: true });
    builtinFetch.mockResolvedValueOnce(Response.json({ id: 'builtin-json', object: 'response', choices: [] }));
    const res = await callRoute(routes, `POST ${path}`, request(path, { model: 'linx', ...body }, {
      type: 'solid', webId: WEB_ID, tokenType: 'DPoP', accessToken: 'dpop-token', dpopProof: 'proof',
    }));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).id).toBe('builtin-json');
    expect(runtime.execute).not.toHaveBeenCalled();
    const init = builtinFetch.mock.calls[0]?.[1] as RequestInit;
    expect(new Headers(init.headers).get('authorization')).toContain('Bearer deployment-key');
  });

  it('streams a real Responses transcript through the deployment route without the Pod runtime', async () => {
    const { routes, runtime, builtinFetch } = createFixture({ builtin: true });
    builtinFetch.mockResolvedValueOnce(new Response([
      'event: response.created',
      'data: {"type":"response.created","response":{"id":"resp_builtin"}}',
      '',
      'event: response.output_text.delta',
      'data: {"type":"response.output_text.delta","delta":"real-answer"}',
      '',
      'event: response.completed',
      'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":4,"output_tokens":2,"total_tokens":6}}}',
      '',
      '',
    ].join('\n'), { headers: { 'content-type': 'text/event-stream' } }));
    const res = await callRoute(routes, 'POST /v1/responses', request('/v1/responses', {
      model: 'linx-lite', stream: true, input: 'hello',
    }, {
      type: 'solid', webId: WEB_ID, tokenType: 'DPoP', accessToken: 'dpop-token', dpopProof: 'proof',
    }));
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.body).toContain('"type":"response.created"');
    expect(res.body).toContain('"id":"resp_builtin"');
    expect(res.body).toContain('"delta":"real-answer"');
    expect(res.body).not.toContain('"type":"response.usage"');
    expect(res.body).toContain('"usage":{"input_tokens":4,"output_tokens":2,"total_tokens":6}');
    expect(res.body).toContain('"type":"response.completed"');
    expect(res.body.trim().endsWith('data: [DONE]')).toBe(true);
    expect(runtime.execute).not.toHaveBeenCalled();
  });

  it('fails a deployment-owned Responses stream that reports response.failed without leaking the key', async () => {
    const { routes, builtinFetch } = createFixture({ builtin: true });
    const secret = 'deployment-key-SENTINEL';
    builtinFetch.mockResolvedValueOnce(new Response(
      'data: {"type":"response.created","response":{"id":"resp_failed"}}\n\n'
      + `data: {"type":"response.failed","response":{"error":{"type":"invalid_request_error","message":"Incorrect API key provided: ${secret}","code":"invalid_api_key"}}}\n\n`,
      { headers: { 'content-type': 'text/event-stream' } },
    ));
    const res = await callRoute(routes, 'POST /v1/responses', request('/v1/responses', {
      model: 'linx', stream: true, input: 'hello',
    }, {
      type: 'solid', webId: WEB_ID, tokenType: 'DPoP', accessToken: 'dpop-token', dpopProof: 'proof',
    }));
    expect(res.body).not.toContain(secret);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Deployment model stream failed');
  });
});

describe('AiGatewayHandler', () => {
  it.each([false, true])('forwards only bounded client invocation metadata (stream=%s)', async stream => {
    const { routes, runtime } = createFixture();
    const req = request('/v1/chat/completions', {
      model: 'gpt-5', stream, messages: [{ role: 'user', content: 'hello' }],
      invocationMetadata: { sessionId: 'body-must-not-override' },
    });
    req.headers = {
      ...req.headers, 'X-OpenCode-Session': 'conversation-123', 'User-Agent': 'Xpod/0.4.21',
      authorization: 'Bearer gateway-client-key', cookie: 'private-cookie', dpop: 'private-proof',
      'x-forwarded-for': 'private-address', 'x-arbitrary': 'private-header',
    };
    const res = await callRoute(routes, 'POST /v1/chat/completions', req);
    expect(res.statusCode).toBe(200);
    expect(runtime.execute.mock.calls[0][0].invocationMetadata).toEqual({ sessionId: 'conversation-123', userAgent: 'Xpod/0.4.21' });
    expect(runtime.execute.mock.calls[0][0].apiKey).toBe('sk-primary');
    expect(JSON.stringify(runtime.execute.mock.calls[0][0])).not.toContain('gateway-client-key');
  });

  it('keeps the execution proof and session inside the Gateway for ordinary providers', async () => {
    const { routes, runtime } = createFixture();
    const req = request('/v1/chat/completions', {
      model: 'gpt-5', messages: [{ role: 'user', content: 'hello' }],
    }, undefined, {
      'x-xpod-execution-proof': 'fixture-execution-proof',
      'x-opencode-session': 'fixture-local-session',
      'user-agent': 'Xpod/0.4.21',
    });
    const res = await callRoute(routes, 'POST /v1/chat/completions', req);
    expect(res.statusCode).toBe(200);
    expect(runtime.execute.mock.calls[0][0].invocationMetadata).toEqual({ userAgent: 'Xpod/0.4.21' });
    expect(JSON.stringify(runtime.execute.mock.calls[0][0])).not.toContain('fixture-execution-proof');
  });

  it.each([['one', 'two'], 'a'.repeat(257), 'bad\nvalue', 'first, second', ''].map(value => ({ value })))('rejects invalid session metadata $value', async ({ value }) => {
    const { routes, runtime } = createFixture();
    const req = request('/v1/chat/completions', { model: 'gpt-5', messages: [{ role: 'user', content: 'hello' }] });
    req.headers['x-opencode-session'] = value;
    const res = await callRoute(routes, 'POST /v1/chat/completions', req);
    expect(res.statusCode).toBe(400);
    expect(runtime.execute).not.toHaveBeenCalled();
  });

  it('rejects duplicate wire headers even when the HTTP server collapses them', async () => {
    const { routes, runtime } = createFixture();
    const req = request('/v1/chat/completions', { model: 'gpt-5', messages: [{ role: 'user', content: 'hello' }] });
    req.headers['user-agent'] = 'Xpod/0.4.21';
    req.rawHeaders = ['User-Agent', 'Xpod/0.4.21', 'user-agent', 'other-client'];
    const res = await callRoute(routes, 'POST /v1/chat/completions', req);
    expect(res.statusCode).toBe(400);
    expect(runtime.execute).not.toHaveBeenCalled();
  });

  it.each(['x'.repeat(513), 'client\u0000invalid', 'client\u007finvalid'])('rejects invalid user agent metadata', async value => {
    const { routes, runtime } = createFixture();
    const req = request('/v1/chat/completions', { model: 'gpt-5', messages: [{ role: 'user', content: 'hello' }] });
    req.headers['user-agent'] = value;
    const res = await callRoute(routes, 'POST /v1/chat/completions', req);
    expect(res.statusCode).toBe(400);
    expect(runtime.execute).not.toHaveBeenCalled();
  });

  afterEach(() => {
    resetInternalLoggerFactory();
  });

  it('logs completed non-streaming inferences with routing metadata and no prompt content', async () => {
    const logs = captureLogs();
    const { routes } = createFixture({
      events: [
        { type: 'response.started', id: 'chatcmpl_1' },
        { type: 'text.delta', text: 'hi' },
        { type: 'usage', usage: { inputTokens: 4, outputTokens: 6, totalTokens: 10 } },
        { type: 'response.completed', finishReason: 'stop' },
      ],
    });

    const res = await callRoute(routes, 'POST /v1/chat/completions', request('/v1/chat/completions', {
      model: 'gpt-5',
      stream: false,
      messages: [{ role: 'user', content: 'super secret prompt' }],
    }));

    expect(res.statusCode).toBe(200);
    const line = logs.map((entry) => entry.message).find((message) => message.startsWith('AI Gateway inference'));
    expect(line).toBeDefined();
    expect(line).toContain('protocol=chatCompletions');
    expect(line).toContain('model=gpt-5');
    expect(line).toContain('stream=false');
    expect(line).toContain('outcome=completed');
    expect(line).toMatch(/durationMs=\d+/);
    expect(line).toContain('usage=input:4,output:6,total:10');
    expect(line).not.toContain('super secret prompt');
    expect(line).not.toContain('sk-primary');
  });

  it('logs streamed inferences with the event count and terminal finish reason', async () => {
    const logs = captureLogs();
    const { routes } = createFixture({
      events: [
        { type: 'response.started', id: 'resp_1' },
        { type: 'text.delta', text: 'hi' },
        { type: 'usage', usage: { inputTokens: 2, outputTokens: 3 } },
        { type: 'response.completed', finishReason: 'stop' },
      ],
    });

    const res = await callRoute(routes, 'POST /v1/chat/completions', request('/v1/chat/completions', {
      model: 'gpt-5',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }));

    expect(res.statusCode).toBe(200);
    const line = logs.map((entry) => entry.message).find((message) => message.startsWith('AI Gateway inference'));
    expect(line).toContain('stream=true');
    expect(line).toContain('outcome=completed');
    expect(line).toContain('events=4');
    expect(line).toContain('finishReason=stop');
    expect(line).toContain('usage=input:2,output:3');
  });

  it('aggregates non-streaming chat completions without exposing provider secrets to the handler', async () => {
    const { routes, runtime } = createFixture({
      events: [
        { type: 'response.started', id: 'chatcmpl_1' },
        { type: 'text.delta', text: 'hi' },
        { type: 'tool.started', callId: 'call_1', name: 'lookup' },
        { type: 'tool.arguments.delta', callId: 'call_1', delta: '{"q":"xpod"}' },
        { type: 'tool.completed', callId: 'call_1' },
        { type: 'usage', usage: { inputTokens: 4, outputTokens: 6, totalTokens: 10 } },
        { type: 'response.completed', finishReason: 'tool_calls' },
      ],
    });

    const res = await callRoute(routes, 'POST /v1/chat/completions', request('/v1/chat/completions', {
      model: 'gpt-5',
      stream: false,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
    }));

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({
      id: 'chatcmpl_1',
      object: 'chat.completion',
      model: 'gpt-5',
      choices: [{
        message: {
          role: 'assistant',
          content: 'hi',
          tool_calls: [{
            id: 'call_1',
            type: 'function',
            function: { name: 'lookup', arguments: '{"q":"xpod"}' },
          }],
        },
        finish_reason: 'tool_calls',
      }],
      usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 },
    });
    expect(runtime.execute).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'sk-primary' }));
    expect(JSON.stringify(res.body)).not.toContain('sk-primary');
  });

  it('streams each protocol as SSE with per-response serializer and DONE terminator', async () => {
    const { routes } = createFixture();

    const responses = await callRoute(routes, 'POST /v1/responses', request('/v1/responses', {
      model: 'gpt-5',
      stream: true,
      input: 'hi',
    }));
    const messages = await callRoute(routes, 'POST /v1/messages', request('/v1/messages', {
      model: 'gpt-5',
      stream: true,
      max_tokens: 64,
      messages: [{ role: 'user', content: 'hi' }],
    }));
    const chat = await callRoute(routes, 'POST /v1/chat/completions', request('/v1/chat/completions', {
      model: 'gpt-5',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }));

    expect(responses.headers['content-type']).toContain('text/event-stream');
    expect(responses.body).toContain('data: {"type":"response.output_item.added","output_index":0,"item":{"id":"msg_0","type":"message","role":"assistant","status":"in_progress","content":[]}}');
    expect(responses.body).toContain('data: {"type":"response.output_text.delta","item_id":"msg_0","output_index":0,"content_index":0,"delta":"hel"}');
    expect(responses.body.trim().endsWith('data: [DONE]')).toBe(true);
    // Classic Chat and Responses framing stays data-only in this phase.
    expect(responses.body).not.toContain('\nevent:');
    expect(messages.body).toContain('"type":"message_start"');
    // Messages terminates on its own protocol frame; the OpenAI sentinel would be an
    // unknown Messages record for the official Anthropic SDK.
    expect(messages.body).toContain('event: message_stop\ndata: {"type":"message_stop"}');
    expect(messages.body.trim().endsWith('data: {"type":"message_stop"}')).toBe(true);
    const chatChunks: Array<Record<string, unknown>> = (chat.body as string).split('\n\n')
      .map((frame: string) => frame.replace(/^data: /u, ''))
      .filter((data: string) => data && data !== '[DONE]')
      .map((data: string) => JSON.parse(data) as Record<string, unknown>);
    expect(chatChunks).toContainEqual(expect.objectContaining({
      object: 'chat.completion.chunk',
      choices: [expect.objectContaining({ index: 0, delta: { content: 'hel' } })],
    }));
    // Every Chat frame keeps a valid choice array, including the finish frame.
    expect(chatChunks.every((chunk: Record<string, unknown>) => Array.isArray(chunk.choices))).toBe(true);
    expect(chatChunks.at(-1)).toMatchObject({
      choices: [expect.objectContaining({ index: 0, finish_reason: 'stop' })],
    });
    expect(chat.body).not.toContain('\nevent:');
    expect(chat.body.trim().endsWith('data: [DONE]')).toBe(true);
  });

  it('waits for response drain before pulling the next upstream event', async () => {
    const { routes } = createFixture();
    const req = request('/v1/chat/completions', {
      model: 'gpt-5',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    });
    const res = response({ backpressureOnWrite: 1 });
    let settled = false;
    const pending = routes['POST /v1/chat/completions'](req, res, {}).then(() => {
      settled = true;
    });

    await eventually(() => expect(res.writeCount).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    expect(res.writeCount).toBe(1);

    res.emit('drain');
    await pending;
    expect(res.ended).toBe(true);
    expect(res.body!.trim().endsWith('data: [DONE]')).toBe(true);
  });

  it('aborts upstream and returns its iterator when the response closes', async () => {
    const { server, routes } = createServer();
    let upstreamAborted = false;
    let iteratorReturned = false;
    const nextGate = deferred<void>();
    const service = {
      execute: vi.fn(),
      complete: vi.fn(),
      listModels: vi.fn(),
    };
    service.execute.mockImplementation(async({ signal }: { signal: AbortSignal }) => {
      signal.addEventListener('abort', () => {
        upstreamAborted = true;
      }, { once: true });
      return {
        frontend: new ChatCompletionsFrontend(),
        events: {
          [Symbol.asyncIterator]() {
            let index = 0;
            return {
              async next() {
                if (index++ === 0) {
                  return { done: false, value: { type: 'response.started', id: 'resp_1' } as GatewayEvent };
                }
                await nextGate.promise;
                return { done: true, value: undefined };
              },
              async return() {
                iteratorReturned = true;
                nextGate.resolve();
                return { done: true, value: undefined };
              },
            };
          },
        },
      };
    });
    registerAiGatewayRoutes(server, { service: service as any });
    const req = request('/v1/chat/completions', {
      model: 'gpt-5',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    });
    const res = response();
    const pending = routes['POST /v1/chat/completions'](req, res, {});

    await eventually(() => expect(res.writeCount).toBe(1));
    res.emit('close');
    await pending;

    expect(upstreamAborted).toBe(true);
    expect(iteratorReturned).toBe(true);
    expect(res.ended).toBe(false);
    expect(res.listenerCount('close')).toBe(0);
    expect(res.listenerCount('drain')).toBe(0);
  });

  it('returns normalized HTTP JSON without SSE headers when streaming fails before the first event', async () => {
    const { server, routes } = createServer();
    const service = {
      execute: vi.fn(async() => ({
        frontend: new ChatCompletionsFrontend(),
        events: {
          async *[Symbol.asyncIterator]() {
            throw Object.assign(new Error('No usable credential is available for the requested model'), { status: 403 });
          },
        },
      })),
      complete: vi.fn(),
      listModels: vi.fn(),
    };
    registerAiGatewayRoutes(server, { service: service as any });

    const res = await callRoute(routes, 'POST /v1/chat/completions', request('/v1/chat/completions', {
      model: 'gpt-5',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }));

    expect(res.statusCode).toBe(403);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.headers['content-type']).not.toContain('text/event-stream');
    expect(JSON.parse(res.body).error.code).toBe('provider_error');
  });

  it.each([
    'service_access_missing',
    'pod_interface_key_missing',
    'pod_interface_key_rejected',
    'caller_dpop_replay_unsupported',
  ])('returns 403 service_access_missing when %s prevents model discovery', async (podAccessFailure) => {
    const { server, routes } = createServer();
    const service = {
      execute: vi.fn(),
      complete: vi.fn(),
      listModels: vi.fn(async() => {
        throw new Error(podAccessFailure);
      }),
    };
    registerAiGatewayRoutes(server, { service: service as any });

    const res = await callRoute(routes, 'GET /v1/models', request('/v1/models'));

    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body)).toMatchObject({
      error: {
        code: 'service_access_missing',
      },
    });
    // The reason behind the wire code stays internal: the gateway caller only ever learns
    // the stable service_access_missing code, not which Pod credential state caused it.
    expect(JSON.parse(res.body).error.message).toBe('Pod service access is missing or has been revoked');
  });

  it('aggregates reasoning, signatures, tools, usage and finish reason in all non-streaming protocol shapes', async () => {
    const { routes } = createFixture({
      events: [
        { type: 'response.started', id: 'resp_reasoning' },
        { type: 'reasoning.delta', text: 'think' },
        { type: 'reasoning.signature', provider: 'anthropic', signature: 'sig_1' },
        { type: 'text.delta', text: 'answer' },
        { type: 'tool.started', callId: 'call_1', name: 'lookup' },
        { type: 'tool.arguments.delta', callId: 'call_1', delta: '{"q":"xpod"}' },
        { type: 'tool.completed', callId: 'call_1' },
        { type: 'usage', usage: { inputTokens: 7, outputTokens: 11, totalTokens: 18 } },
        { type: 'response.completed', finishReason: 'tool_use' },
      ],
    });

    const responses = await callRoute(routes, 'POST /v1/responses', request('/v1/responses', {
      model: 'gpt-5',
      input: 'hi',
    }));
    const messages = await callRoute(routes, 'POST /v1/messages', request('/v1/messages', {
      model: 'gpt-5',
      max_tokens: 64,
      messages: [{ role: 'user', content: 'hi' }],
    }));
    const chat = await callRoute(routes, 'POST /v1/chat/completions', request('/v1/chat/completions', {
      model: 'gpt-5',
      messages: [{ role: 'user', content: 'hi' }],
    }));

    expect(JSON.parse(responses.body)).toMatchObject({
      output: expect.arrayContaining([
        {
          id: 'rs_0',
          type: 'reasoning',
          status: 'completed',
          summary: [{ type: 'summary_text', text: 'think' }],
          encrypted_content: 'sig_1',
        },
        {
          id: 'fc_call_1',
          type: 'function_call',
          call_id: 'call_1',
          name: 'lookup',
          arguments: '{"q":"xpod"}',
          status: 'completed',
        },
      ]),
      usage: { input_tokens: 7, output_tokens: 11, total_tokens: 18 },
    });
    expect(JSON.parse(messages.body)).toMatchObject({
      content: expect.arrayContaining([
        { type: 'thinking', thinking: 'think', signature: 'sig_1' },
        { type: 'tool_use', id: 'call_1', name: 'lookup', input: { q: 'xpod' } },
      ]),
      stop_reason: 'tool_use',
      usage: { input_tokens: 7, output_tokens: 11 },
    });
    expect(JSON.parse(chat.body)).toMatchObject({
      choices: [{
        message: {
          role: 'assistant',
          content: 'answer',
          reasoning_content: 'think',
          reasoning_signature: 'sig_1',
          tool_calls: [{
            id: 'call_1',
            type: 'function',
            function: { name: 'lookup', arguments: '{"q":"xpod"}' },
          }],
        },
        finish_reason: 'tool_calls',
      }],
      usage: { prompt_tokens: 7, completion_tokens: 11, total_tokens: 18 },
    });
  });

  it('keeps each native thinking block and its own signature in non-streaming Messages and Responses output', async () => {
    const { routes } = createFixture({
      events: [
        { type: 'response.started', id: 'resp_two_thinking' },
        { type: 'reasoning.delta', text: 'first thought', blockIndex: 0 },
        { type: 'reasoning.signature', provider: 'anthropic', signature: 'sig_first', blockIndex: 0 },
        { type: 'reasoning.delta', text: 'second thought', blockIndex: 1 },
        { type: 'reasoning.signature', provider: 'anthropic', signature: 'sig_second', blockIndex: 1 },
        { type: 'text.delta', text: 'answer' },
        { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } },
        { type: 'response.completed', finishReason: 'stop' },
      ],
    });

    const messages = await callRoute(routes, 'POST /v1/messages', request('/v1/messages', {
      model: 'gpt-5',
      max_tokens: 64,
      messages: [{ role: 'user', content: 'hi' }],
    }));
    const responses = await callRoute(routes, 'POST /v1/responses', request('/v1/responses', {
      model: 'gpt-5',
      input: 'hi',
    }));

    expect(JSON.parse(messages.body).content).toEqual([
      { type: 'thinking', thinking: 'first thought', signature: 'sig_first' },
      { type: 'thinking', thinking: 'second thought', signature: 'sig_second' },
      { type: 'text', text: 'answer' },
    ]);
    expect(JSON.parse(responses.body).output).toEqual([
      {
        id: 'rs_0',
        type: 'reasoning',
        status: 'completed',
        summary: [{ type: 'summary_text', text: 'first thought' }],
        encrypted_content: 'sig_first',
      },
      {
        id: 'rs_1',
        type: 'reasoning',
        status: 'completed',
        summary: [{ type: 'summary_text', text: 'second thought' }],
        encrypted_content: 'sig_second',
      },
      {
        id: 'msg_2',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'answer', annotations: [] }],
      },
    ]);
  });

  it('reports a truncated non-streaming response as incomplete with a partial message item', async () => {
    const { routes } = createFixture({
      events: [
        { type: 'response.started', id: 'resp_truncated' },
        { type: 'text.delta', text: 'partial answer' },
        { type: 'usage', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } },
        { type: 'response.completed', finishReason: 'max_tokens' },
      ],
    });

    const responses = await callRoute(routes, 'POST /v1/responses', request('/v1/responses', {
      model: 'gpt-5',
      input: 'hi',
    }));

    expect(JSON.parse(responses.body)).toMatchObject({
      id: 'resp_truncated',
      object: 'response',
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
      output: [{
        id: 'msg_0',
        type: 'message',
        role: 'assistant',
        status: 'incomplete',
        content: [{ type: 'output_text', text: 'partial answer', annotations: [] }],
      }],
    });
  });

  it('aborts the upstream adapter when the client connection closes', async () => {
    const onAbort = vi.fn();
    const { routes } = createFixture({ onAbort });
    const req = request('/v1/chat/completions', {
      model: 'gpt-5',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    });
    const res = response();
    const promise = routes['POST /v1/chat/completions'](req, res, {});

    for (let index = 0; index < 50 && res.writeCount === 0; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(res.writeCount).toBeGreaterThan(0);
    res.emit('close');
    await promise;

    expect(onAbort).toHaveBeenCalledOnce();
  });

  it('allows credential failover before the first client event and forbids switching after streaming starts', async () => {
    const pre = createFixture({ firstProviderFails: true });
    const preRes = await callRoute(pre.routes, 'POST /v1/chat/completions', request('/v1/chat/completions', {
      model: 'gpt-5',
      stream: false,
      messages: [{ role: 'user', content: 'hi' }],
    }));

    expect(preRes.statusCode).toBe(200);
    expect(pre.runtime.execute).toHaveBeenCalledTimes(2);
    expect(pre.store.recordFailure).toHaveBeenCalledWith(expect.objectContaining({ credentialId: 'cred_openai' }));

    const post = createFixture({ failAfterFirstEvent: true });
    const postRes = await callRoute(post.routes, 'POST /v1/chat/completions', request('/v1/chat/completions', {
      model: 'gpt-5',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }));

    expect(postRes.body).toContain('data: {"error"');
    expect(post.runtime.execute).toHaveBeenCalledTimes(1);
  });

  it('lists only models available to the current Solid WebID', async () => {
    const { routes } = createFixture({ otherWebIdCredential: true });
    const ok = await callRoute(routes, 'GET /v1/models', request('/v1/models'));
    expect(ok.statusCode).toBe(200);
    const body = JSON.parse(ok.body);
    expect(body.data.map((model: any) => model.id)).toContain('gpt-5');
    expect(body.data.map((model: any) => model.id)).not.toContain('gpt-4.1');
    expect(body.data.map((model: any) => model.id)).not.toContain('deepseek-chat');

  });

  it('does not register acceptance provenance endpoint unless explicitly enabled', () => {
    const { routes } = createFixture();

    expect(routes['GET /v1/xpod/acceptance/provenance']).toBeUndefined();
  });

  it('accepts a Solid principal for acceptance provenance', async () => {
    const { routes } = createFixture({ acceptanceEndpointsEnabled: true });
    const path = '/v1/xpod/acceptance/provenance?model=gpt-5';

    const result = await callRoute(routes, 'GET /v1/xpod/acceptance/provenance', request(path, undefined, {
      type: 'solid',
      webId: WEB_ID,
      viaGatewayApiKey: true,
      gatewayKeyFingerprint: 'sha256:test-caller',
    }));
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toMatchObject({
      webId: WEB_ID,
      gatewayKeyFingerprint: 'sha256:test-caller',
    });
  });

  it('validates acceptance provenance model input and fails unresolved credentials honestly', async () => {
    const { routes } = createFixture({ acceptanceEndpointsEnabled: true });
    const auth = {
      type: 'solid',
      webId: WEB_ID,
      viaGatewayApiKey: true,
      gatewayKeyFingerprint: 'sha256:test-caller',
    } as const;

    const missingModel = await callRoute(routes, 'GET /v1/xpod/acceptance/provenance', request(
      '/v1/xpod/acceptance/provenance',
      undefined,
      auth,
    ));
    expect(missingModel.statusCode).toBe(400);

    const unresolved = await callRoute(routes, 'GET /v1/xpod/acceptance/provenance', request(
      '/v1/xpod/acceptance/provenance?model=missing-model',
      undefined,
      auth,
    ));
    expect(unresolved.statusCode).toBe(404);
  });

  it('returns server-derived acceptance provenance without client or provider secrets', async () => {
    const { routes } = createFixture({ acceptanceEndpointsEnabled: true });
    const callerFingerprint = 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

    const res = await callRoute(routes, 'GET /v1/xpod/acceptance/provenance', request(
      '/v1/xpod/acceptance/provenance?model=gpt-5',
      undefined,
      {
        type: 'solid',
        webId: WEB_ID,
        viaGatewayApiKey: true,
        gatewayKeyFingerprint: callerFingerprint,
      },
      {
        'x-xpod-gateway-key-fingerprint': callerFingerprint,
      },
    ));

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toMatchObject({
      webId: WEB_ID,
      gatewayKeyFingerprint: callerFingerprint,
      credentialIriHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
      secretCellRefHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
      providerId: 'openai',
      providerRouteSource: 'pod-credential',
      xpodBaseUrl: 'http://localhost',
    });
    expect(JSON.stringify(body)).not.toContain('xpod_gw_v1_');
    expect(JSON.stringify(body)).not.toContain('sk-primary');
    expect(body.credentialIri).toBeUndefined();
    expect(body.secretCellRef).toBeUndefined();
    expect(body.secretPayload).toBeUndefined();
  });

  it('maps bounded body errors to 400 and 413', async () => {
    const { routes } = createFixture();
    const invalid = await callRoute(routes, 'POST /v1/chat/completions', request('/v1/chat/completions', '{'));
    expect(invalid.statusCode).toBe(400);
    expect(JSON.parse(invalid.body).error.code).toBe('invalid_request');

    const { server, routes: limitedRoutes } = createServer();
    registerAiGatewayRoutes(server, { service: createFixture().service, jsonBodyLimitBytes: 8 });
    const oversize = await callRoute(limitedRoutes, 'POST /v1/chat/completions', request('/v1/chat/completions', {
      model: 'gpt-5',
      messages: [{ role: 'user', content: 'hi' }],
    }));
    expect(oversize.statusCode).toBe(413);
  });
});

describe('AiGatewayHandler Retry-After wire boundary', () => {
  afterEach(() => resetInternalLoggerFactory());

  /** A registered-handler service whose provider fails with one controlled normalized error. */
  function failingService(error: unknown) {
    const execute = vi.fn(async() => ({
      frontend: new ChatCompletionsFrontend(),
      events: {
        async *[Symbol.asyncIterator](): AsyncGenerator<GatewayEvent> {
          throw error;
        },
      },
    }));
    const complete = vi.fn(async() => { throw error; });
    const service = { execute, complete, listModels: vi.fn() } as unknown as AiGatewayService;
    return { service, execute, complete };
  }

  it('emits a delay-seconds hint as a valid HTTP Retry-After without dropping structured details', async () => {
    const error = new GatewayProtocolError('fixture rate limited', {
      code: 'provider_error',
      status: 429,
      details: { provider: 'openai', classification: 'rate_limited', retryAfter: '37' },
    });
    const { service } = failingService(error);
    const { server, routes } = createServer();
    registerAiGatewayRoutes(server, { service });

    const res = await callRoute(routes, 'POST /v1/chat/completions', request('/v1/chat/completions', {
      model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }],
    }));

    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('37');
    expect(res.headers['content-type']).toContain('application/json');
    expect(JSON.parse(res.body)).toEqual({
      error: {
        code: 'provider_error',
        message: 'fixture rate limited',
        details: { provider: 'openai', classification: 'rate_limited', retryAfter: '37' },
      },
    });
  });

  it('normalizes a valid HTTP-date hint to a canonical header value', async () => {
    const deadline = new Date(Date.now() + 90_000);
    deadline.setUTCMilliseconds(0);
    const error = new GatewayProtocolError('fixture upstream unavailable', {
      code: 'provider_error',
      status: 503,
      details: { classification: 'upstream_unavailable', retryAfter: deadline.toUTCString() },
    });
    const { service } = failingService(error);
    const { server, routes } = createServer();
    registerAiGatewayRoutes(server, { service });

    const res = await callRoute(routes, 'POST /v1/chat/completions', request('/v1/chat/completions', {
      model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }],
    }));

    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe(deadline.toUTCString());
    expect(JSON.parse(res.body).error.details.retryAfter).toBe(deadline.toUTCString());
  });

  it.each([
    ['obsolete RFC 850 date', (date: Date) => {
      const weekday = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][date.getUTCDay()];
      const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][date.getUTCMonth()];
      const pad = (value: number): string => String(value).padStart(2, '0');
      return `${weekday}, ${pad(date.getUTCDate())}-${month}-${pad(date.getUTCFullYear() % 100)} `
        + `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} GMT`;
    }],
    ['obsolete asctime date', (date: Date) => {
      const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][date.getUTCDay()];
      const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][date.getUTCMonth()];
      const pad = (value: number): string => String(value).padStart(2, '0');
      return `${weekday} ${month} ${String(date.getUTCDate()).padStart(2, ' ')} `
        + `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} ${date.getUTCFullYear()}`;
    }],
  ])('interprets %s', async (_label, render) => {
    const deadline = new Date(Date.now() + 86_400_000);
    deadline.setUTCMilliseconds(0);
    const error = new GatewayProtocolError('fixture rate limited', {
      code: 'provider_error', status: 429, details: { retryAfter: render(deadline) },
    });
    const { service } = failingService(error);
    const { server, routes } = createServer();
    registerAiGatewayRoutes(server, { service });
    const res = await callRoute(routes, 'POST /v1/chat/completions', request('/v1/chat/completions', {
      model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }],
    }));
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe(deadline.toUTCString());
  });

  it('clamps an already-elapsed HTTP-date to retry-now instead of a past date', async () => {
    const error = new GatewayProtocolError('fixture rate limited', {
      code: 'provider_error', status: 429, details: { retryAfter: 'Wed, 25 Nov 2020 17:07:08 GMT' },
    });
    const { service } = failingService(error);
    const { server, routes } = createServer();
    registerAiGatewayRoutes(server, { service });
    const res = await callRoute(routes, 'POST /v1/chat/completions', request('/v1/chat/completions', {
      model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }],
    }));
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('0');
  });

  it('emits the hint for a stream that fails before the first event while keeping the JSON error shape', async () => {
    const error = new GatewayProtocolError('fixture rate limited', {
      code: 'provider_error',
      status: 429,
      details: { classification: 'rate_limited', retryAfter: '12' },
    });
    const { service, execute } = failingService(error);
    const { server, routes } = createServer();
    registerAiGatewayRoutes(server, { service });

    const res = await callRoute(routes, 'POST /v1/chat/completions', request('/v1/chat/completions', {
      model: 'gpt-5', stream: true, messages: [{ role: 'user', content: 'hi' }],
    }));

    expect(execute).toHaveBeenCalledOnce();
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('12');
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.headers['content-type']).not.toContain('text/event-stream');
    expect(JSON.parse(res.body)).toMatchObject({
      error: { code: 'provider_error', details: { retryAfter: '12' } },
    });
  });

  it.each([
    'invalid retry hint',
    '37\nX-Injected: private',
    '37\r\nX-Injected: private',
    '30.5',
    '1e3',
    '+30',
    '-30',
    '',
    '   ',
    '999999999999999999999999',
    'Wed, 25 Nov 2026 17:07:08 UTC',
    '2026-11-25T17:07:08Z',
    'tomorrow',
    // Calendar forms that Date.UTC would silently roll over instead of rejecting.
    'Wed, 31 Feb 2027 17:07:08 GMT',
    'Wed, 25 Nov 2026 25:07:08 GMT',
    'Wed, 25 Nov 2026 17:61:08 GMT',
    'Wed, 25 Nov 2026 17:07:60 GMT',
    'Wed, 25 Nov 12345 17:07:08 GMT',
    // Overflowing delay-seconds beyond a finite, safe integer.
    '9007199254740993',
  ])('never turns malformed hint %j into a header', async hint => {
    const error = new GatewayProtocolError('fixture rate limited', {
      code: 'provider_error', status: 429, details: { retryAfter: hint },
    });
    const { service } = failingService(error);
    const { server, routes } = createServer();
    registerAiGatewayRoutes(server, { service });

    const res = await callRoute(routes, 'POST /v1/chat/completions', request('/v1/chat/completions', {
      model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }],
    }));

    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBeUndefined();
    expect(res.headers['content-type']).toContain('application/json');
    expect(JSON.parse(res.body).error.details.retryAfter).toBe(hint);
  });

  it('ignores non-string hints instead of coercing them', async () => {
    const error = new GatewayProtocolError('fixture rate limited', {
      code: 'provider_error', status: 429, details: { retryAfter: 37 },
    });
    const { service } = failingService(error);
    const { server, routes } = createServer();
    registerAiGatewayRoutes(server, { service });
    const res = await callRoute(routes, 'POST /v1/chat/completions', request('/v1/chat/completions', {
      model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }],
    }));
    expect(res.headers['retry-after']).toBeUndefined();
  });

  it('does not mutate headers after SSE streaming has started', async () => {
    const error = new GatewayProtocolError('upstream reset', {
      code: 'provider_error', status: 429, details: { classification: 'rate_limited', retryAfter: '12' },
    });
    const service = {
      execute: vi.fn(async() => ({
        frontend: new ChatCompletionsFrontend(),
        events: {
          async *[Symbol.asyncIterator](): AsyncGenerator<GatewayEvent> {
            yield { type: 'response.started', id: 'resp_1' };
            throw error;
          },
        },
      })),
      complete: vi.fn(),
      listModels: vi.fn(),
    };
    const { server, routes } = createServer();
    registerAiGatewayRoutes(server, { service: service as any });

    const res = await callRoute(routes, 'POST /v1/chat/completions', request('/v1/chat/completions', {
      model: 'gpt-5', stream: true, messages: [{ role: 'user', content: 'hi' }],
    }));

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.headers['retry-after']).toBeUndefined();
    expect(res.body).toContain('"retryAfter":"12"');
    expect(res.body.trim().endsWith('data: [DONE]')).toBe(true);
    // Every header mutation happened before any body byte; nothing was added mid-stream.
    expect(res.headerMutations.filter((mutation: HeaderMutation) => mutation.writeCount !== 0)).toEqual([]);
    expect(res.headerMutations.map((mutation: HeaderMutation) => mutation.name.toLowerCase())).not.toContain('retry-after');
  });

  it('keeps early Messages 429 JSON status and Retry-After before any SSE byte', async () => {
    const error = new GatewayProtocolError('fixture rate limited', {
      code: 'provider_error',
      status: 429,
      details: { provider: 'custom', classification: 'rate_limited', retryAfter: '17' },
    });
    const service = {
      execute: vi.fn(async() => ({
        frontend: new MessagesFrontend(),
        events: {
          async *[Symbol.asyncIterator](): AsyncGenerator<GatewayEvent> {
            throw error;
          },
        },
      })),
      complete: vi.fn(),
      listModels: vi.fn(),
    };
    const { server, routes } = createServer();
    registerAiGatewayRoutes(server, { service: service as any });

    const res = await callRoute(routes, 'POST /v1/messages', request('/v1/messages', {
      model: 'claude-sonnet-4-5', stream: true, max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
    }));

    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('17');
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.body).not.toContain('event:');
    expect(JSON.parse(res.body)).toMatchObject({
      error: { code: 'provider_error', details: { retryAfter: '17' } },
    });
  });

  it('frames a late Messages provider failure as a protocol-owned error event without replay or Retry-After', async () => {
    const error = new GatewayProtocolError('controlled interruption', {
      code: 'provider_error',
      status: 503,
      details: { provider: 'custom', classification: 'upstream_unavailable', retryAfter: '9' },
    });
    const service = {
      execute: vi.fn(async() => ({
        frontend: new MessagesFrontend(),
        route: { model: 'claude-sonnet-4-5-20250929' },
        events: {
          async *[Symbol.asyncIterator](): AsyncGenerator<GatewayEvent> {
            yield { type: 'response.started', id: 'msg_partial' };
            yield { type: 'text.delta', text: 'partial-fixture' };
            throw error;
          },
        },
      })),
      complete: vi.fn(),
      listModels: vi.fn(),
    };
    const { server, routes } = createServer();
    registerAiGatewayRoutes(server, { service: service as any });

    const res = await callRoute(routes, 'POST /v1/messages', request('/v1/messages', {
      model: 'claude-sonnet-4-5', stream: true, max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
    }));

    expect(res.statusCode).toBe(200);
    expect(res.headers['retry-after']).toBeUndefined();
    expect(service.execute).toHaveBeenCalledTimes(1);
    expect(res.body).toContain('event: message_start\ndata: {"type":"message_start"');
    expect(res.body).toContain('"model":"claude-sonnet-4-5-20250929"');
    expect(res.body).toContain('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"controlled interruption"}}');
    expect(res.body).not.toContain('[DONE]');
    expect(res.body).not.toContain('retryAfter');
  });

  it('rejects invalid X-Xpod-Routing-Policy / X-Xpod-Privacy-Boundary headers with 400 and forwards valid ones', async () => {
    const service = {
      execute: vi.fn(),
      complete: vi.fn(async () => ({ id: 'chatcmpl_1', object: 'chat.completion', choices: [] })),
      listModels: vi.fn(),
    };
    const { server, routes } = createServer();
    registerAiGatewayRoutes(server, { service: service as any });

    const badReq = request('/v1/chat/completions', {
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'hi' }],
    });
    badReq.headers['x-xpod-routing-policy'] = 'invalid-policy';
    const badRes = await callRoute(routes, 'POST /v1/chat/completions', badReq);
    expect(badRes.statusCode).toBe(400);
    expect(JSON.parse(badRes.body)).toMatchObject({ error: { code: 'invalid_request' } });
    expect(service.complete).not.toHaveBeenCalled();

    const okReq = request('/v1/chat/completions', {
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'hi' }],
    });
    okReq.headers['x-xpod-routing-policy'] = 'home-first';
    okReq.headers['x-xpod-privacy-boundary'] = 'local-only';
    const okRes = await callRoute(routes, 'POST /v1/chat/completions', okReq);
    expect(okRes.statusCode).toBe(200);
    expect(service.complete).toHaveBeenCalledWith(expect.objectContaining({
      routing: { policy: 'home-first', privacy: 'local-only' },
    }));
  });

  it('handles POST /v1/decisions with validation, routing headers, and normalized JSON response', async () => {
    const decisionResponse = {
      id: 'dec_1',
      model: 'linx-decision',
      answers: [{ id: 'safe', type: 'predicate', probability: 0.91 }],
      usage: { input_tokens: 15, output_tokens: 0, total_tokens: 15 },
    };
    const service = {
      execute: vi.fn(),
      complete: vi.fn(),
      executeDecision: vi.fn(async () => decisionResponse),
      listModels: vi.fn(),
    };
    const { server, routes } = createServer();
    registerAiGatewayRoutes(server, { service: service as any });

    const badRes = await callRoute(routes, 'POST /v1/decisions', request('/v1/decisions', {
      model: 'linx-decision',
      input: 'evidence',
      questions: [],
    }));
    expect(badRes.statusCode).toBe(400);
    expect(JSON.parse(badRes.body)).toMatchObject({ error: { code: 'invalid_request' } });
    expect(service.executeDecision).not.toHaveBeenCalled();

    const okReq = request('/v1/decisions', {
      model: 'linx-decision',
      input: 'evidence',
      questions: [{ name: 'safe', type: 'predicate', instructions: 'Safe?' }],
    });
    okReq.headers['x-xpod-routing-policy'] = 'cost-free';
    const okRes = await callRoute(routes, 'POST /v1/decisions', okReq);
    expect(okRes.statusCode).toBe(200);
    expect(JSON.parse(okRes.body)).toEqual({ ...decisionResponse, answers: [{ name: 'safe', type: 'predicate', probability: 0.91 }] });
    expect(service.executeDecision).toHaveBeenCalledWith(expect.objectContaining({
      routing: { policy: 'cost-free', privacy: 'default' },
      request: expect.objectContaining({ model: 'linx-decision' }),
    }));
  });
});
