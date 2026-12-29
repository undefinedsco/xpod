import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveGatewayClient } from '@undefineds.co/xpod-client';
import { executeReportSubmitCommand } from '../../../src/cli/commands/report';
import { executeRdfSparqlCommand } from '../../../src/cli/commands/rdf';
import { executeSuperAgentControlCommand } from '../../../src/cli/commands/superagent-control';
import { executeTaskCancelCommand } from '../../../src/cli/commands/task';
import { AiConnectionsInvocationKeyIssuer } from '../../../src/api/ai-gateway/auth/AiConnectionsInvocationKeyIssuer';
import { AesInvocationTokenCodec } from '../../../src/api/ai-gateway/auth/InvocationTokenCodec';
import type { StoreContext } from '../../../src/api/chatkit/store';
import { dropAbandonedSuperAgentControl } from '../../../src/api/runs/SuperAgentControlAccess';
import {
  buildSuperAgentControlEnv, createAcpSuperAgentControlResolver, type OpenSuperAgentControl,
} from '../../../src/api/runs/SuperAgentControlContext';

const scope = { webId: 'https://id.example/alice/profile/card#me', podIri: 'https://pod.example/alice/', deviceId: 'mac-mini' };
const granted: StoreContext = {
  userId: scope.webId,
  auth: { type: 'solid', webId: scope.webId, authorizedPodUrl: scope.podIri, taskCredential: { credentialRef: 'grant-1', version: 1 } },
};

interface Seen { method?: string; url?: string; authorization?: string; contentType?: string; body: string }

describe('SuperAgent control access', () => {
  const codec = new AesInvocationTokenCodec({ active: { kid: 'active', secret: 'fake-invocation-secret' } });
  const cleanups: Array<() => Promise<unknown>> = [];
  let storageDir: string;
  let now: number;
  let context: () => Promise<StoreContext | undefined>;
  let seen: Seen[];
  let gatewayUrl: string;
  let respond: (response: ServerResponse) => void;

  beforeEach(async () => {
    storageDir = await mkdtemp(path.join(os.tmpdir(), 'xpod-control-'));
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }));
    now = Date.parse('2026-12-19T00:00:00Z');
    context = async () => granted;
    seen = [];
    respond = (response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"ok":true}');
    };
    // Accepts exactly what the real Gateway would: an unexpired SuperAgent credential.
    const server = createServer((request: IncomingMessage, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request as AsyncIterable<Buffer>) chunks.push(chunk);
        const { authorization } = request.headers;
        seen.push({ method: request.method, url: request.url, authorization, contentType: request.headers['content-type'],
          body: Buffer.concat(chunks).toString('utf8') });
        const claims = codec.decode(authorization?.slice('Bearer '.length) ?? '');
        if (claims?.actor?.agentRole === 'superagent' && claims.actor.runId === 'run-1' && claims.expiresAt.getTime() > now) respond(response);
        else response.writeHead(401).end();
      })();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(() => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }));
    gatewayUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function open(options: { role?: string; signal?: AbortSignal } = {}) {
    const issuer = new AiConnectionsInvocationKeyIssuer({
      codec, deployment: 'local', baseUrl: 'https://unreachable.invalid/v1', now: () => new Date(now),
    });
    const control = await createAcpSuperAgentControlResolver<StoreContext>({
      loadTask: async () => ({ metadata: { agentRole: options.role ?? 'superagent' } }),
      issueInvocation: input => issuer.issue(input),
      gatewayUrl: `${gatewayUrl}/v1`,
    })({
      runId: 'run-1', taskId: 'task-1', threadId: 'thread-1', workspace: 'file:///repo', scope, context: granted, storageDir,
      resolveContext: () => context(), signal: options.signal ?? new AbortController().signal,
    });
    if (control) cleanups.push(() => control.close());
    return control;
  }

  const env = (control: OpenSuperAgentControl) => buildSuperAgentControlEnv(control.binding);
  const status = (control: OpenSuperAgentControl) => executeSuperAgentControlCommand({ operation: 'status' }, { env: env(control) });

  async function send(control: OpenSuperAgentControl, method: string, url: string, token?: string): Promise<number> {
    const bearer = token ?? await readFile(control.binding.credentialFile, 'utf8');
    const response = await fetch(`${control.binding.gatewayUrl}${url}`, {
      method, headers: { authorization: `Bearer ${bearer}` }, ...(method !== 'GET' && { body: '{}' }),
    });
    return response.status;
  }

  it('renews active ownership through the same freshly signed relay and stops on close', async () => {
    let renewed!: () => void;
    const observedRenewal = new Promise<void>((resolve) => { renewed = resolve; });
    respond = (response) => {
      const operation = JSON.parse(seen[seen.length - 1].body).operation;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        status: 'current', instanceId: 'run-1', current: { instanceId: 'run-1', generation: 7 },
        leaseExpiresAt: '2026-12-19T00:02:00.000Z', expired: false,
      }));
      if (operation === 'renew') renewed();
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const control = (await open())!;
      await vi.advanceTimersByTimeAsync(30_000);
      await observedRenewal;
      await control.close();
      await vi.advanceTimersByTimeAsync(90_000);
      expect(seen.map(({ body }) => JSON.parse(body))).toEqual([
        { operation: 'status' }, { operation: 'renew', expectedGeneration: 7 },
      ]);
      for (const request of seen) {
        const claims = codec.decode(request.authorization!.slice('Bearer '.length))!;
        expect(claims.actor).toMatchObject({ runId: 'run-1', agentRole: 'superagent' });
      }
      expect(await readdir(path.join(storageDir, 'run-control'))).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps commands working long after the first credential expired', async () => {
    const control = (await open())!;
    for (let hour = 0; hour < 3; hour += 1) {
      await expect(status(control)).resolves.toEqual({ ok: true });
      now += 60 * 60_000;
    }
    expect(new Set(seen.map(({ authorization }) => authorization)).size).toBe(3);
    // Each credential keeps its short default lifetime.
    for (const { authorization } of seen) {
      const { expiresAt, issuedAt } = codec.decode(authorization!.slice('Bearer '.length))!;
      expect(expiresAt.getTime() - issuedAt.getTime()).toBe(10 * 60_000);
    }
  });

  it('serves the requests of every documented command', async () => {
    const options = { env: env((await open())!) };
    await executeSuperAgentControlCommand({ operation: 'workers' }, options);
    await executeTaskCancelCommand({ taskId: 'task-2', reason: 'done' }, options);
    await executeReportSubmitCommand({ taskId: 'task-2', verdict: 'approved', summary: 'ok' }, options);
    respond = (response) => {
      response.writeHead(200, { 'content-type': 'application/sparql-results+json', 'x-xpod-sparql-truncated': 'true' });
      response.end('{"head":{"vars":["s"]},"results":{"bindings":[{"s":{"type":"literal","value":"a"}}]}}');
    };
    const result = await executeRdfSparqlCommand({ query: 'SELECT ?s WHERE { ?s ?p ?o }', scope: '.data/task/' } as never, options as never);
    expect(JSON.stringify(result)).toContain('"truncated":true');

    expect(seen.map(({ method, url, contentType }) => [ method, url!.replace(/\d{4}\/\d\d\/\d\d/u, 'DAY'), contentType ])).toEqual([
      [ 'POST', expect.stringMatching(/^\/alice\//u), 'application/json' ],
      [ 'PATCH', '/alice/.data/task/index.ttl', 'application/sparql-update' ],
      [ 'PATCH', '/alice/.data/reports/DAY/reports.ttl', 'application/sparql-update' ],
      [ 'POST', '/alice/.data/task/-/sparql', 'application/sparql-query' ],
    ]);
  });

  it.each([
    [ 'GET', '/alice/profile/card' ],
    [ 'GET', '/alice/.data/task/index.ttl' ],
    [ 'PUT', '/alice/.data/task/index.ttl' ],
    [ 'DELETE', '/alice/.data/task/index.ttl' ],
    [ 'PATCH', '/alice/settings/ai.ttl' ],
    [ 'PATCH', '/alice/.data/task/index.ttl?x=1' ],
    [ 'PATCH', '/alice/.data/a%2F..%2Freports.ttl' ],
    [ 'POST', '/alice/-/sparql' ],
    [ 'POST', '/bob/.data/-/sparql' ],
    [ 'POST', '/alice/%2e%2e/bob/-/sparql' ],
    [ 'POST', '/v1/chat/completions' ],
    [ 'GET', '/v1/models' ],
  ])('refuses %s %s before issuing a credential', async (method, url) => {
    const control = (await open())!;
    const resolve = vi.fn(context);
    context = resolve;
    expect(await send(control, method, url)).toBe(404);
    expect(resolve).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
  });

  it('stops at the first command after the grant is revoked', async () => {
    const control = (await open())!;
    await status(control);
    context = async () => undefined;
    await expect(status(control)).rejects.toMatchObject({ code: 'grant_unavailable', data: { status: 403 } });
    expect(seen).toHaveLength(1);
  });

  it('reports an issuer outage as retryable and recovers', async () => {
    const control = (await open())!;
    context = async () => { throw new Error('fake outage'); };
    await expect(status(control)).rejects.toMatchObject({ code: 'gateway_unavailable', data: { status: 503 } });
    context = async () => granted;
    await expect(status(control)).resolves.toEqual({ ok: true });
  });

  it('accepts only its own token', async () => {
    const control = (await open())!;
    expect(await send(control, 'PATCH', '/alice/.data/task/index.ttl', 'xpod_inv_v1.fake')).toBe(401);
    expect(seen).toEqual([]);
  });

  it('keeps the credential out of the environment and the file private', async () => {
    const control = (await open())!;
    const { credentialFile } = control.binding;
    const token = await readFile(credentialFile, 'utf8');
    expect(token).not.toContain('xpod_inv_v1.');
    expect(JSON.stringify(control.binding)).not.toContain(token);
    expect(JSON.stringify(env(control))).not.toContain(token);
    if (process.platform !== 'win32') {
      expect((await stat(credentialFile)).mode & 0o777).toBe(0o600);
      expect((await stat(path.dirname(credentialFile))).mode & 0o777).toBe(0o700);
    }
  });

  it('ends with the Run and leaves no credential behind', async () => {
    const run = new AbortController();
    const control = (await open({ signal: run.signal }))!;
    const options = { env: env(control) };
    const client = await resolveGatewayClient(options);
    run.abort();
    await expect(fetch(client.transportOrigin!)).rejects.toThrow();
    await control.close();
    expect(await readdir(path.join(storageDir, 'run-control'))).toEqual([]);
    // Without its file the command fails instead of using a person's own login.
    await expect(resolveGatewayClient(options)).rejects.toMatchObject({ code: 'agent_credential_unavailable' });
  });

  it('opens nothing for a worker', async () => {
    expect(await open({ role: 'worker' })).toBeUndefined();
    expect(await readdir(storageDir)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('never follows a link, and only the storage owner drops what a crash left', async () => {
    const outside = path.join(storageDir, 'outside');
    await mkdir(outside);
    await writeFile(path.join(outside, 'kept'), 'kept');
    await symlink(outside, path.join(storageDir, 'run-control'));
    await expect(open()).rejects.toThrow('replaced');
    expect(await readdir(outside)).toEqual([ 'kept' ]);

    await dropAbandonedSuperAgentControl(storageDir);
    expect(await readdir(outside)).toEqual([ 'kept' ]);
    // A crash skips close(); the owner's takeover removes the file an orphaned sandbox could still read.
    const crashed = (await open())!;
    await dropAbandonedSuperAgentControl(storageDir);
    await expect(stat(crashed.binding.credentialFile)).rejects.toThrow();
  });

  it('keeps the credentials of SuperAgent Runs that are active at the same time apart', async () => {
    const first = (await open())!;
    const second = (await open())!;
    expect(second.binding.credentialFile).not.toBe(first.binding.credentialFile);
    expect(await status(first)).toEqual({ ok: true });
    await second.close();
    // Ending one Run never takes the other's credential away.
    expect((await stat(first.binding.credentialFile)).isFile()).toBe(true);
    expect(await status(first)).toEqual({ ok: true });
  });

  it('still prefers the environment credential other callers use', async () => {
    const client = await resolveGatewayClient({
      env: { XPOD_POD_URL: scope.podIri, XPOD_INVOCATION_TOKEN: 'xpod_inv_v1.fake', XPOD_AGENT_CREDENTIAL_FILE: '/missing' },
    });
    expect(client.token).toBe('xpod_inv_v1.fake');
  });
});
