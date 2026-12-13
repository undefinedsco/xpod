import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import { buildAuthenticatedFetch, generateDpopKeyPair } from '@inrupt/solid-client-authn-core';
import { compactVerify, decodeProtectedHeader, importJWK } from 'jose';
import {
  createHostedPlatformModels,
  HostedPlatformRouteError,
  resolveHostedPlatformAuthority,
  type HostedPlatformAuthority,
  type HostedPlatformSession,
} from '../../ui/src/solid/hosted-platform-models';

/**
 * Lane: the managed Local platform route (§9.3) against two disposable HTTP
 * origins, with no stack and no external network.
 *
 * Nothing here is a Cloud, an issuer or a user: one loopback server plays "this
 * Local Gateway" and another plays "the Cloud API the pairing names". Both
 * record the exact wire request they received, so the evidence is which origin
 * was contacted, which URL the DPoP proof was bound to, and that only one call
 * was made per operation. The access token is a synthetic string - the proof is
 * real, the grant is a fixture - and no traffic leaves the machine.
 */

const WEB_ID = 'https://node.example/alice/profile/card#me';
const ACCESS_TOKEN = 'fixture-dpop-access-token-not-a-real-grant';

interface RecordedCall {
  method: string;
  path: string;
  authorization: string | null;
  dpop: string | null;
  dpopProof: DpopProof | undefined;
  podUrl: string | null;
  body: string;
}

interface DpopProof {
  htu?: string;
  htm?: string;
  ath?: string;
  jti?: string;
  validSignature: boolean;
}

interface ControlledEndpoint {
  origin: string;
  calls: RecordedCall[];
  /** Requests that arrived while this endpoint was asked to answer nothing. */
  setHandler(handler: (call: RecordedCall) => { status: number; body: unknown; headers?: Record<string, string> }): void;
  close(): Promise<void>;
}

async function startEndpoint(
  initial: (call: RecordedCall) => { status: number; body: unknown; headers?: Record<string, string> },
): Promise<ControlledEndpoint> {
  const calls: RecordedCall[] = [];
  let handler = initial;
  const server: Server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const body = await readBody(request);
    const call: RecordedCall = {
      method: request.method ?? 'GET',
      path: request.url ?? '/',
      authorization: headerValue(request, 'authorization'),
      dpop: headerValue(request, 'dpop'),
      dpopProof: await readProof(request, body),
      podUrl: headerValue(request, 'x-xpod-pod-url'),
      body,
    };
    calls.push(call);
    const answer = handler(call);
    response.writeHead(answer.status, { 'content-type': 'application/json', ...answer.headers });
    response.end(JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    calls,
    setHandler: (next) => { handler = next; },
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    }),
  };
}

function headerValue(request: IncomingMessage, name: string): string | null {
  const value = request.headers[name];
  return typeof value === 'string' ? value : Array.isArray(value) ? value[0] ?? null : null;
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Read the proof as data: which URL and method it was minted for, and whether
 * its signature verifies under the key it publishes. That is the property the
 * whole route depends on, so it is asserted at the wire, not at the caller.
 */
async function readProof(request: IncomingMessage, body: string): Promise<DpopProof | undefined> {
  const header = headerValue(request, 'dpop');
  if (!header) return undefined;
  try {
    const headerJson = decodeProtectedHeader(header);
    const jwk = (headerJson as { jwk?: Record<string, unknown> }).jwk;
    const payload = JSON.parse(
      Buffer.from(header.split('.')[1] ?? '', 'base64url').toString('utf8'),
    ) as DpopProof;
    let validSignature = false;
    if (jwk) {
      const key = await importJWK(jwk as never, 'ES256');
      validSignature = (await compactVerify(header, key)).payload.length > 0;
    }
    void body;
    return {
      htu: payload.htu,
      htm: payload.htm,
      ath: payload.ath,
      jti: payload.jti,
      validSignature,
    };
  } catch {
    return { validSignature: false };
  }
}

function sessionFor(
  owner: () => { webId?: string; issuer?: string },
  authorizedFetch: typeof fetch,
): HostedPlatformSession {
  return { authorizedFetch, currentOwner: owner };
}

function authorityFor(origin: string): HostedPlatformAuthority {
  return { webId: WEB_ID, issuer: `${origin}/`, apiOrigin: origin };
}

async function dpopFetch(origin: string): Promise<typeof fetch> {
  // Real DPoP signing, synthetic grant: the proof is bound to whatever URL this
  // fetch is handed, exactly as the browser session's capability is.
  const key = await generateDpopKeyPair();
  return buildAuthenticatedFetch(ACCESS_TOKEN, { dpopKey: key });
}

const openEndpoints: ControlledEndpoint[] = [];

afterEach(async () => {
  while (openEndpoints.length > 0) {
    await openEndpoints.pop()?.close();
  }
});

async function endpoint(
  initial: (call: RecordedCall) => { status: number; body: unknown; headers?: Record<string, string> },
): Promise<ControlledEndpoint> {
  const created = await startEndpoint(initial);
  openEndpoints.push(created);
  return created;
}

describe('the hosted platform route over real HTTP', () => {
  test('signs the CN directory and both platform models for the configured API tenant', async () => {
    const issuer = 'https://id.undefineds.cn/';
    const apiOrigin = 'https://api.undefineds.cn';
    const local = await endpoint(() => ({ status: 404, body: { error: 'local inference was not requested' } }));
    const cloud = await endpoint(call => {
      if (call.path === '/v1/models') {
        return { status: 200, body: { data: [{ id: 'linx' }, { id: 'linx-lite' }] } };
      }
      if (call.path === '/v1/chat/completions') {
        const { model } = JSON.parse(call.body) as { model: string };
        return { status: 200, body: { choices: [{ message: { content: model } }] } };
      }
      return { status: 404, body: {} };
    });
    const pairing = {
      webId: WEB_ID, issuer, configuredIssuer: issuer, cloudUrl: apiOrigin, managed: true,
      pageOrigin: local.origin, podUrl: `${local.origin}/private-pod/`,
    };
    expect(resolveHostedPlatformAuthority({ ...pairing, cloudUrl: 'https://api.undefineds.co' }))
      .toEqual({ status: 'rejected', reason: 'tenant_mismatch' });
    const resolution = resolveHostedPlatformAuthority(pairing);
    expect(resolution).toEqual({
      status: 'ready', authority: { webId: WEB_ID, issuer, apiOrigin },
    });
    if (resolution.status !== 'ready') throw new Error('The CN authority was rejected');

    const signedFetch = buildAuthenticatedFetch(ACCESS_TOKEN, {
      dpopKey: await generateDpopKeyPair(),
      fetch: (async (input, init) => {
        const url = new URL(String(input));
        expect(url.origin).toBe(apiOrigin);
        // Preserve the signed headers; only the test transport resolves them
        // to a loopback fixture. No request reaches the public deployment.
        const response = await fetch(`${cloud.origin}${url.pathname}${url.search}`, init);
        // DNS indirection changes neither the effective URL nor its origin.
        return Object.defineProperty(response, 'url', { value: url.href });
      }) as typeof fetch,
    });
    const hosted = createHostedPlatformModels({
      authority: resolution.authority,
      session: sessionFor(() => ({ webId: WEB_ID, issuer }), signedFetch),
    });

    expect((await hosted.listCatalog()).map(({ id }) => id)).toEqual(['linx', 'linx-lite']);
    for (const model of ['linx', 'linx-lite']) {
      const result = await hosted.chat({ model, messages: [{ role: 'user', content: 'fixture prompt' }] });
      expect(result.status).toBe(200);
      await expect(result.json()).resolves.toMatchObject({ choices: [{ message: { content: model } }] });
    }
    expect(cloud.calls.map(call => [call.method, call.path])).toEqual([
      ['GET', '/v1/models'], ['POST', '/v1/chat/completions'], ['POST', '/v1/chat/completions'],
    ]);
    for (const call of cloud.calls) {
      expect(call.dpopProof).toMatchObject({
        validSignature: true, htu: `${apiOrigin}${call.path}`, htm: call.method,
      });
      expect(call.podUrl).toBeNull();
    }
    expect(local.calls).toEqual([]);
  });

  test('signs the directory and one Chat for the Cloud origin, and calls each exactly once', async () => {
    const cloud = await endpoint((call) => call.path === '/v1/models'
      ? {
        status: 200,
        body: {
          data: [
            { id: 'linx', display_name: 'Linx', provider: 'cloud' },
            { id: 'linx-lite', display_name: 'Linx Lite', provider: 'cloud' },
          ],
        },
      }
      : { status: 200, body: { id: 'hosted-completion', choices: [{ message: { content: 'OK' } }] } });
    const local = await endpoint(() => ({ status: 400, body: { error: 'caller_dpop_replay_unsupported' } }));

    const resolution = resolveHostedPlatformAuthority({
      webId: WEB_ID,
      issuer: `${cloud.origin}/`,
      configuredIssuer: `${cloud.origin}/`,
      cloudUrl: cloud.origin,
      managed: true,
      pageOrigin: local.origin,
      podUrl: `${local.origin}/alice/`,
    });
    expect(resolution.status).toBe('ready');
    if (resolution.status !== 'ready') throw new Error('authority was not accepted');

    const models = createHostedPlatformModels({
      authority: resolution.authority,
      session: sessionFor(
        () => ({ webId: WEB_ID, issuer: `${cloud.origin}/` }),
        await dpopFetch(cloud.origin),
      ),
    });

    await expect(models.listCatalog()).resolves.toEqual([
      { id: 'linx', displayName: 'Linx', provider: 'cloud' },
      { id: 'linx-lite', displayName: 'Linx Lite', provider: 'cloud' },
    ]);
    await expect(models.chat({
      model: 'linx',
      messages: [{ role: 'user', content: 'Reply OK.' }],
      max_tokens: 1,
      stream: false,
    })).resolves.toMatchObject({ status: 200 });

    // Exactly one directory read and one Chat reached Cloud; the Local Gateway,
    // which would answer with the DPoP-replay refusal, was never asked.
    expect(cloud.calls.map((call) => `${call.method} ${call.path}`))
      .toEqual(['GET /v1/models', 'POST /v1/chat/completions']);
    expect(local.calls).toEqual([]);

    const [directory, chat] = cloud.calls;
    for (const call of [directory!, chat!]) {
      expect(call.authorization).toBe(`DPoP ${ACCESS_TOKEN}`);
      expect(call.dpopProof?.validSignature).toBe(true);
      // The proof names the Cloud URL, not the Local one: this is the property
      // a captured Local proof can never have.
      expect(call.dpopProof?.htu).toBe(`${cloud.origin}${call.path}`);
      expect(call.dpopProof?.htm).toBe(call.method);
      expect(call.dpopProof?.ath).toBe(createHash('sha256').update(ACCESS_TOKEN).digest('base64url'));
      // Nothing about the Local deployment rides along.
      expect(call.podUrl).toBeNull();
    }
    expect(JSON.parse(chat!.body)).toMatchObject({ model: 'linx', max_tokens: 1 });
  });

  test('reaches the same directory and Chat as a direct Cloud (builtin) client', async () => {
    const cloud = await endpoint((call) => call.path === '/v1/models'
      ? { status: 200, body: { data: [{ id: 'linx' }, { id: 'linx-lite' }] } }
      : { status: 200, body: { id: 'builtin-completion' } });

    // The builtin/cloud-edition path: the same scoped call, made directly.
    const direct = await dpopFetch(cloud.origin);
    const directCatalog = await direct(`${cloud.origin}/v1/models`, {
      headers: { accept: 'application/json' },
    });
    expect(directCatalog.status).toBe(200);
    await expect(directCatalog.json()).resolves.toEqual({ data: [{ id: 'linx' }, { id: 'linx-lite' }] });
    const directChat = await direct(`${cloud.origin}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'linx', messages: [{ role: 'user', content: 'Reply OK.' }] }),
    });
    expect(directChat.status).toBe(200);

    expect(cloud.calls.map((call) => `${call.method} ${call.path}`))
      .toEqual(['GET /v1/models', 'POST /v1/chat/completions']);
    expect(cloud.calls.map((call) => call.dpopProof?.htu)).toEqual([
      `${cloud.origin}/v1/models`,
      `${cloud.origin}/v1/chat/completions`,
    ]);
  });

  test('never contacts an origin the verified issuer does not imply', async () => {
    const cloud = await endpoint(() => ({ status: 200, body: { data: [{ id: 'linx' }] } }));
    const untrusted = await endpoint(() => ({ status: 200, body: { data: [{ id: 'attacker' }] } }));

    const resolution = resolveHostedPlatformAuthority({
      webId: WEB_ID,
      issuer: `${cloud.origin}/`,
      cloudUrl: untrusted.origin,
      managed: true,
      pageOrigin: 'http://127.0.0.1:3000',
    });

    expect(resolution).toEqual({ status: 'rejected', reason: 'tenant_mismatch' });
    expect(cloud.calls).toEqual([]);
    expect(untrusted.calls).toEqual([]);
  });

  test('refuses to adopt a response after the owner changed', async () => {
    const cloud = await endpoint(() => ({ status: 200, body: { data: [{ id: 'linx' }] } }));
    let owner = { webId: WEB_ID, issuer: `${cloud.origin}/` };
    const models = createHostedPlatformModels({
      authority: authorityFor(cloud.origin),
      session: sessionFor(() => owner, await dpopFetch(cloud.origin)),
    });

    // One successful read establishes the route works for this owner.
    await expect(models.listCatalog()).resolves.toHaveLength(1);
    expect(cloud.calls).toHaveLength(1);

    owner = { webId: 'https://node.example/bob/profile/card#me', issuer: `${cloud.origin}/` };
    await expect(models.listCatalog()).rejects.toMatchObject({
      code: 'stale_owner',
      message: 'Solid 会话已改变，请重新登录后再试。',
    });
    // The replaced session made no request at all.
    expect(cloud.calls).toHaveLength(1);
  });

  test('reports a Cloud failure locally without falling back to the Local Gateway', async () => {
    const cloud = await endpoint(() => ({ status: 503, body: { error: 'platform_unavailable' } }));
    const local = await endpoint(() => ({ status: 200, body: { data: [{ id: 'local-fallback' }] } }));
    const models = createHostedPlatformModels({
      authority: authorityFor(cloud.origin),
      session: sessionFor(() => ({ webId: WEB_ID, issuer: `${cloud.origin}/` }), await dpopFetch(cloud.origin)),
    });

    await expect(models.listCatalog()).rejects.toMatchObject({
      code: 'platform_request_failed',
      message: '云端平台模型目录读取失败。',
    });
    // Chat keeps the upstream status and body for the caller; only a transport
    // or address failure becomes a local route error.
    const chatFailure = await models.chat({ model: 'linx', messages: [] });
    expect(chatFailure.status).toBe(503);
    await expect(chatFailure.json()).resolves.toEqual({ error: 'platform_unavailable' });

    expect(cloud.calls.map((call) => call.path)).toEqual(['/v1/models', '/v1/chat/completions']);
    expect(local.calls).toEqual([]);
  });

  test('refuses a redirect to another origin and sends nothing there', async () => {
    const other = await endpoint(() => ({ status: 200, body: { data: [{ id: 'redirected' }] } }));
    const cloud = await endpoint(() => ({
      status: 302,
      body: {},
      headers: { location: `${other.origin}/v1/models` },
    }));
    const models = createHostedPlatformModels({
      authority: authorityFor(cloud.origin),
      session: sessionFor(() => ({ webId: WEB_ID, issuer: `${cloud.origin}/` }), await dpopFetch(cloud.origin)),
    });

    // `redirect: 'error'` makes the transport refuse the hop; either way the
    // caller gets a typed local failure, never the other origin's answer.
    const failure = await models.listCatalog().then(
      () => { throw new Error('expected the redirect to be refused'); },
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(HostedPlatformRouteError);
    expect(['redirected', 'platform_request_failed']).toContain((failure as HostedPlatformRouteError).code);
    expect(other.calls).toEqual([]);
    expect(cloud.calls).toHaveLength(1);
  });

  test('sends every reserved platform spelling to Cloud as the one bare wire id', async () => {
    const cloud = await endpoint(() => ({ status: 200, body: { id: 'hosted-completion' } }));
    const local = await endpoint(() => ({ status: 200, body: { data: [{ id: 'local-fallback' }] } }));
    const models = createHostedPlatformModels({
      authority: authorityFor(cloud.origin),
      session: sessionFor(() => ({ webId: WEB_ID, issuer: `${cloud.origin}/` }), await dpopFetch(cloud.origin)),
    });

    for (const [requested, wire] of [
      ['linx', 'linx'],
      ['undefineds/linx', 'linx'],
      ['xpod-builtin/linx', 'linx'],
      ['linx-lite', 'linx-lite'],
      ['undefineds/linx-lite', 'linx-lite'],
      ['xpod-builtin/linx-lite', 'linx-lite'],
    ] as const) {
      const response = await models.chat({ model: requested, messages: [] });
      expect(response.status, requested).toBe(200);
      await response.arrayBuffer();
    }

    // One signed request per call, each naming the canonical Cloud URL and the
    // bare id Cloud's builtin connection accepts. The Local Gateway was never
    // asked, so nothing fell back.
    expect(cloud.calls.map((call) => call.path)).toEqual(Array.from({ length: 6 }, () => '/v1/chat/completions'));
    expect(cloud.calls.map((call) => JSON.parse(call.body).model))
      .toEqual(['linx', 'linx', 'linx', 'linx-lite', 'linx-lite', 'linx-lite']);
    expect(cloud.calls.every((call) => call.dpopProof?.htu === `${cloud.origin}/v1/chat/completions`)).toBe(true);
    expect(cloud.calls.every((call) => call.dpopProof?.validSignature)).toBe(true);
    expect(cloud.calls.every((call) => call.podUrl === null)).toBe(true);
    expect(local.calls).toEqual([]);
  });

  test('refuses a directory whose owner changed between headers and JSON', async () => {
    // A response whose headers are written first and whose JSON body only
    // arrives after the session has been replaced.
    const cloud = await endpoint(() => ({ status: 200, body: { data: [{ id: 'linx' }] } }));
    let live: { webId?: string; issuer?: string } = { webId: WEB_ID, issuer: `${cloud.origin}/` };
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const models = createHostedPlatformModels({
      authority: authorityFor(cloud.origin),
      session: sessionFor(() => live, (async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await (await dpopFetch(cloud.origin))(input, init);
        const bytes = new Uint8Array(await response.arrayBuffer());
        return new Response(new ReadableStream<Uint8Array>({
          async start(controller) {
            // An empty first chunk still surfaces the headers, which is the
            // window the contract is about.
            controller.enqueue(bytes.subarray(0, 0));
            await released;
            controller.enqueue(bytes);
            controller.close();
          },
        }), { status: response.status, headers: response.headers });
      }) as typeof fetch),
    });

    const inFlight = models.listCatalog();
    await new Promise((resolve) => setTimeout(resolve, 20));
    live = { webId: 'https://node.example/bob/profile/card#me', issuer: `${cloud.origin}/` };
    release();

    await expect(inFlight).rejects.toMatchObject({
      code: 'stale_owner',
      message: 'Solid 会话已改变，请重新登录后再试。',
    });
    expect(cloud.calls).toHaveLength(1);
  });

  test('stops a Chat body that arrives after the owner changed', async () => {
    const cloud = await endpoint(() => ({ status: 200, body: { id: 'hosted' } }));
    let live: { webId?: string; issuer?: string } = { webId: WEB_ID, issuer: `${cloud.origin}/` };
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const models = createHostedPlatformModels({
      authority: authorityFor(cloud.origin),
      session: sessionFor(() => live, (async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await (await dpopFetch(cloud.origin))(input, init);
        const bytes = new Uint8Array(await response.arrayBuffer());
        return new Response(new ReadableStream<Uint8Array>({
          async start(controller) {
            await released;
            controller.enqueue(bytes);
            controller.close();
          },
        }), { status: response.status, headers: response.headers });
      }) as typeof fetch),
    });

    const response = await models.chat({ model: 'linx', messages: [] });
    expect(response.status).toBe(200);
    live = { webId: 'https://node.example/bob/profile/card#me', issuer: `${cloud.origin}/` };
    release();

    await expect(response.json()).rejects.toMatchObject({ name: 'AbortError' });
    // The ended session's one request is the only request: no replay, no
    // replacement call.
    expect(cloud.calls).toHaveLength(1);
  });

  test('cancels the signed request when the caller stops waiting', async () => {
    const cloud = await endpoint(() => ({ status: 200, body: { data: [] } }));
    const models = createHostedPlatformModels({
      authority: authorityFor(cloud.origin),
      session: sessionFor(() => ({ webId: WEB_ID, issuer: `${cloud.origin}/` }), await dpopFetch(cloud.origin)),
    });
    const controller = new AbortController();
    controller.abort();

    await expect(models.listCatalog({ signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(cloud.calls).toEqual([]);
  });
});
