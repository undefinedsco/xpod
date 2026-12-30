import { once } from 'node:events';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StoreContext } from '../../../src/api/chatkit/store';
import {
  createRunModelAccessOpener,
  openRunModelAccess,
  type OpenRunModelAccess,
  type RunModelAccessOptions,
} from '../../../src/api/runs/RunModelAccess';
import type { RunInvocation } from '../../../src/api/runs/RunRelay';

interface SeenRequest {
  method?: string;
  url?: string;
  headers: IncomingMessage['headers'];
  body: string;
}

const CHAT_BODY = JSON.stringify({ model: 'deepseek-fake', messages: [{ role: 'user', content: 'hi' }], stream: true });

describe('Run model relay', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function gateway(handler: (request: SeenRequest, response: ServerResponse) => void = (_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"ok":true}');
  }) {
    const seen: SeenRequest[] = [];
    const server: Server = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request as AsyncIterable<Buffer>) chunks.push(chunk);
        const entry = {
          method: request.method, url: request.url, headers: request.headers, body: Buffer.concat(chunks).toString('utf8'),
        };
        seen.push(entry);
        handler(entry, response);
      })();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(() => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }));
    return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen };
  }

  async function relay(issue: RunModelAccessOptions['issue'], signal = new AbortController().signal): Promise<OpenRunModelAccess> {
    const access = await openRunModelAccess({ model: 'deepseek-fake', sessionKey: 'thread-1', issue, signal });
    cleanups.push(() => access.close());
    return access;
  }

  function chat(access: OpenRunModelAccess, init: { token?: string; signal?: AbortSignal } = {}): Promise<Response> {
    return fetch(`${access.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${init.token ?? access.token}`, 'content-type': 'application/json' },
      body: CHAT_BODY,
      signal: init.signal,
    });
  }

  /** A Gateway that starts an event stream and leaves it open until the test acts. */
  async function streamingGateway() {
    let opened!: (response: ServerResponse) => void;
    let aborted!: () => void;
    const stream = new Promise<ServerResponse>((resolve) => { opened = resolve; });
    const upstreamClosed = new Promise<void>((resolve) => { aborted = resolve; });
    const upstream = await gateway((_request, response) => {
      response.once('close', () => aborted());
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: first\n\n');
      opened(response);
    });
    return { ...upstream, stream, upstreamClosed };
  }

  it('listens on loopback and refuses a missing or wrong token without issuing a credential', async () => {
    const { baseUrl, seen } = await gateway();
    const issue = vi.fn(async () => ({ baseUrl, apiKey: 'xpod_inv_v1.fake' }));
    const access = await relay(issue);
    expect(access.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/u);

    const missing = await fetch(`${access.baseUrl}/models`);
    const wrong = await chat(access, { token: 'wrong' });
    const bare = await fetch(`${access.baseUrl}/models`, { headers: { authorization: access.token } });
    const credential = await chat(access, { token: 'xpod_inv_v1.fake' });

    expect([ missing.status, wrong.status, bare.status, credential.status ]).toEqual([ 401, 401, 401, 401 ]);
    expect(issue).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
  });

  it('gives each Run its own token', async () => {
    const issue = vi.fn(async () => undefined);
    const first = await relay(issue);
    const second = await relay(issue);
    expect(first.token).not.toBe(second.token);
    expect((await chat(second, { token: first.token })).status).toBe(401);
  });

  it.each([
    [ 'POST', '/v1/models' ],
    [ 'GET', '/v1/chat/completions' ],
    [ 'POST', '/v1/responses' ],
    [ 'GET', '/v1/models/extra' ],
    [ 'GET', '/alice/profile/card' ],
    [ 'GET', '/constructor' ],
  ])('answers 404 to %s %s', async (method, route) => {
    const { baseUrl, seen } = await gateway();
    const issue = vi.fn(async () => ({ baseUrl, apiKey: 'xpod_inv_v1.fake' }));
    const access = await relay(issue);
    const response = await fetch(new URL(route, access.baseUrl), {
      method, headers: { authorization: `Bearer ${access.token}` }, ...(method === 'POST' && { body: '{}' }),
    });
    expect(response.status).toBe(404);
    expect(issue).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
  });

  it('gets a fresh credential for every request and never forwards the Run token', async () => {
    const { baseUrl, seen } = await gateway();
    let serial = 0;
    const issue = vi.fn(async () => ({ baseUrl, apiKey: `xpod_inv_v1.fake-${++serial}` }));
    const access = await relay(issue);

    const models = await fetch(`${access.baseUrl}/models`, {
      headers: { authorization: `Bearer ${access.token}`, 'x-extra': access.token },
    });
    expect(await models.json()).toEqual({ ok: true });
    expect((await chat(access)).status).toBe(200);

    expect(issue).toHaveBeenCalledTimes(2);
    expect(seen.map(({ method, url, headers }) => [ method, url, headers.authorization ])).toEqual([
      [ 'GET', '/v1/models', 'Bearer xpod_inv_v1.fake-1' ],
      [ 'POST', '/v1/chat/completions', 'Bearer xpod_inv_v1.fake-2' ],
    ]);
    expect(seen[1]!.body).toBe(CHAT_BODY);
    expect(seen[0]!.headers['x-opencode-session']).toMatch(/^[0-9a-f]{64}$/u);
    expect(seen[1]!.headers['x-opencode-session']).toBe(seen[0]!.headers['x-opencode-session']);
    expect(JSON.stringify(seen)).not.toContain(access.token);
  });

  it.each<[string, (baseUrl: string) => Promise<RunInvocation | undefined>]>([
    [ 'a provider key', async baseUrl => ({ baseUrl, apiKey: 'sk-fake-provider-key' }) ],
    [ 'a missing key', async baseUrl => ({ baseUrl }) ],
    [ 'a missing Gateway address', async () => ({ apiKey: 'xpod_inv_v1.fake' }) ],
    [ 'a revoked grant', async () => undefined ],
  ])('answers 403 and forwards nothing for %s', async (_name, issue) => {
    const { baseUrl, seen } = await gateway();
    const access = await relay(() => issue(baseUrl));
    const response = await chat(access);
    const text = await response.text();
    expect(response.status).toBe(403);
    expect(JSON.parse(text)).toMatchObject({ error: { code: 'grant_unavailable' } });
    expect(text).not.toContain('fake');
    expect(seen).toEqual([]);
  });

  it('reports an issuer outage as retryable instead of a revoked grant', async () => {
    const { seen } = await gateway();
    const access = await relay(async () => { throw new Error('fake issuer failure'); });
    const response = await chat(access);
    const text = await response.text();
    expect(response.status).toBe(503);
    expect(text).not.toContain('fake');
    expect(seen).toEqual([]);
  });

  it('stops at the first model call after the grant is revoked', async () => {
    const { baseUrl, seen } = await gateway();
    let granted = true;
    const access = await relay(async () => granted ? { baseUrl, apiKey: 'xpod_inv_v1.fake' } : undefined);
    expect((await chat(access)).status).toBe(200);
    granted = false;
    expect((await chat(access)).status).toBe(403);
    expect(seen).toHaveLength(1);
  });

  it('delivers stream chunks before the Gateway finishes', async () => {
    const { baseUrl, stream } = await streamingGateway();
    const access = await relay(async () => ({ baseUrl, apiKey: 'xpod_inv_v1.fake' }));
    const response = await chat(access);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();

    expect(decoder.decode((await reader.read()).value)).toBe('data: first\n\n');
    const upstream = await stream;
    expect(upstream.writableEnded).toBe(false);
    upstream.write('data: second\n\n');
    expect(decoder.decode((await reader.read()).value)).toBe('data: second\n\n');
    upstream.end();
    expect((await reader.read()).done).toBe(true);
  });

  it('passes through an upstream error status, body and retry-after, but no other headers', async () => {
    const { baseUrl } = await gateway((_request, response) => {
      response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '17', 'set-cookie': 'fake=1' });
      response.end('{"error":{"code":"rate_limited"}}');
    });
    const access = await relay(async () => ({ baseUrl, apiKey: 'xpod_inv_v1.fake' }));
    const response = await chat(access);
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('17');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(await response.json()).toEqual({ error: { code: 'rate_limited' } });
  });

  it('answers 502 when the Gateway is unreachable or redirects', async () => {
    const elsewhere = await gateway();
    const redirecting = await gateway((_request, response) => {
      response.writeHead(307, { location: `${elsewhere.baseUrl}/chat/completions` });
      response.end();
    });
    let baseUrl = redirecting.baseUrl;
    const access = await relay(async () => ({ baseUrl, apiKey: 'xpod_inv_v1.fake' }));
    expect((await chat(access)).status).toBe(502);
    expect(elsewhere.seen).toEqual([]);

    // A listener that is already closed gives a loopback port nobody serves.
    const gone = await openRunModelAccess({
      model: 'unused', sessionKey: 'unused', issue: async () => undefined, signal: new AbortController().signal,
    });
    await gone.close();
    baseUrl = gone.baseUrl;
    expect((await chat(access)).status).toBe(502);
  });

  it('answers 413 to an oversized request', async () => {
    const { baseUrl, seen } = await gateway();
    const access = await relay(async () => ({ baseUrl, apiKey: 'xpod_inv_v1.fake' }));
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(`${access.baseUrl}/chat/completions`, {
        method: 'POST', headers: { authorization: `Bearer ${access.token}` },
      }, (response) => {
        response.resume();
        resolve(response.statusCode);
      });
      request.once('error', reject);
      request.end(Buffer.alloc(64 * 1024 * 1024 + 1));
    });
    expect(status).toBe(413);
    expect(seen).toEqual([]);
  });

  it('aborts the Gateway request when the agent disconnects', async () => {
    const { baseUrl, upstreamClosed, stream } = await streamingGateway();
    const access = await relay(async () => ({ baseUrl, apiKey: 'xpod_inv_v1.fake' }));
    const client = new AbortController();
    const response = await chat(access, { signal: client.signal });
    await response.body!.getReader().read();
    client.abort();
    await upstreamClosed;
    expect((await stream).writableEnded).toBe(false);
  });

  it.each([ 'close()', 'the Run signal' ])('%s stops the listener and the request in flight', async (trigger) => {
    const { baseUrl, upstreamClosed } = await streamingGateway();
    const run = new AbortController();
    const access = await relay(async () => ({ baseUrl, apiKey: 'xpod_inv_v1.fake' }), run.signal);
    const response = await chat(access);
    const reader = response.body!.getReader();
    await reader.read();
    const interrupted = expect(reader.read()).rejects.toThrow();

    if (trigger === 'close()') await access.close();
    else run.abort();
    await interrupted;
    await upstreamClosed;
    // Idempotent: also resolves after the signal already closed the listener.
    await access.close();
    await expect(chat(access)).rejects.toThrow();
  });

  it('does not open for a Run that was already stopped', async () => {
    await expect(openRunModelAccess({
      model: 'deepseek-fake', sessionKey: 'thread-1', issue: async () => undefined, signal: AbortSignal.abort(),
    })).rejects.toThrow();
  });

  describe('opener', () => {
    const context: StoreContext = { userId: 'https://id.example/alice/profile/card#me' };

    async function open(options: {
      gatewayUrl?: string;
      taskModel?: unknown;
      ownerModel?: string;
      taskId?: string;
      resolveContext?: () => Promise<StoreContext | undefined>;
    }) {
      const loadTask = vi.fn(async () => ({ metadata: { model: options.taskModel } }));
      // The issuer's own address must lose to the configured Gateway.
      const issueInvocation = vi.fn(async (_context: StoreContext) => ({
        apiKey: 'xpod_inv_v1.fake', baseUrl: 'http://unused.invalid/v1', model: options.ownerModel,
      }));
      const access = await createRunModelAccessOpener({
        loadTask, issueInvocation, gatewayUrl: options.gatewayUrl ?? 'http://unused.invalid/v1',
      })({
        runId: 'run-1', taskId: 'taskId' in options ? options.taskId : 'task-1', threadId: 'thread-1',
        signal: new AbortController().signal, resolveContext: options.resolveContext ?? (async () => context),
      });
      if (access) cleanups.push(() => access.close());
      return { access, loadTask, issueInvocation };
    }

    it('prefers the Task model over the owner default', async () => {
      const { access, issueInvocation } = await open({ taskModel: ' task-model ', ownerModel: 'owner-model' });
      expect(access?.model).toBe('task-model');
      expect(issueInvocation).not.toHaveBeenCalled();
    });

    it.each([ undefined, '   ', 42 ])('falls back to the owner default when the Task model is %j', async (taskModel) => {
      const { access } = await open({ taskModel, ownerModel: 'owner-model' });
      expect(access?.model).toBe('owner-model');
    });

    it('uses the owner default without a Task', async () => {
      const { access, loadTask } = await open({ taskId: undefined, ownerModel: 'owner-model' });
      expect(access?.model).toBe('owner-model');
      expect(loadTask).not.toHaveBeenCalled();
    });

    it('returns undefined when neither the Task nor the owner has a model', async () => {
      expect((await open({})).access).toBeUndefined();
    });

    it('returns undefined without loading or issuing anything when the owner context is gone', async () => {
      const { access, loadTask, issueInvocation } = await open({ taskModel: 'task-model', resolveContext: async () => undefined });
      expect(access).toBeUndefined();
      expect(loadTask).not.toHaveBeenCalled();
      expect(issueInvocation).not.toHaveBeenCalled();
    });

    it('re-resolves the owner context per request and forwards only to the configured Gateway', async () => {
      const { baseUrl, seen } = await gateway();
      let granted = true;
      const { access, issueInvocation } = await open({
        gatewayUrl: baseUrl, taskModel: 'task-model', resolveContext: async () => granted ? context : undefined,
      });
      expect((await chat(access!)).status).toBe(200);
      expect(issueInvocation).toHaveBeenCalledWith(context);
      granted = false;
      expect((await chat(access!)).status).toBe(403);
      expect(issueInvocation).toHaveBeenCalledOnce();
      expect(seen).toHaveLength(1);
    });
  });
});
