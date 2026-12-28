import { PassThrough } from 'node:stream';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  createOwnerRoomMemberAccessGranter,
  grantMatrixRoomContainerAccess,
} from '../../../src/api/matrix/MatrixRoomAccess';
import { deriveRoomStorageBinding } from '../../../src/api/matrix/MatrixRoomDirectory';
import { InMemoryMatrixRoomInviteStore } from '../../../src/api/matrix/MatrixRoomInvites';
import { matrixUserIdForWebId } from '../../../src/api/matrix/MatrixIdentity';
import { MatrixError } from '../../../src/api/matrix/MatrixError';
import { registerMatrixInviteRoutes } from '../../../src/api/handlers/MatrixInviteHandler';
import type { ApiServer } from '../../../src/api/ApiServer';
import type { AuthenticatedRequest } from '../../../src/api/middleware/AuthMiddleware';
import type { MatrixStore } from '../../../src/api/matrix/types';
import type { PodAccessFetchProvider } from '../../../src/api/ai-gateway/pod/OwnerPodAccess';

const alice = 'https://id.example/alice#me';
const bob = 'https://id.example/bob#me';
const carol = 'https://id.example/carol#me';
const alicePod = 'https://pods.example/alice/';
const bobPod = 'https://pods.example/bob/';
const roomId = '!group-1:xpod.example';
const binding = deriveRoomStorageBinding(alicePod, roomId);
const roomContainer = binding.roomContainer;
const aliceMxid = matrixUserIdForWebId(alice, 'xpod.example');
const bobMxid = matrixUserIdForWebId(bob, 'xpod.example');

function createMockServer() {
  const routes: Record<string, { handler: Function; options?: { public?: boolean } }> = {};
  const capture = (method: string, routePath: string, handler: Function, options?: { public?: boolean }) => {
    routes[`${method} ${routePath}`] = { handler, options };
  };
  const server = {
    get: vi.fn((p: string, h: Function, o?: { public?: boolean }) => capture('GET', p, h, o)),
    post: vi.fn((p: string, h: Function, o?: { public?: boolean }) => capture('POST', p, h, o)),
    delete: vi.fn((p: string, h: Function, o?: { public?: boolean }) => capture('DELETE', p, h, o)),
  } as unknown as ApiServer;
  return { server, routes };
}

function createRequest(url: string, body?: unknown, webId?: string): AuthenticatedRequest {
  const req = new PassThrough() as PassThrough & AuthenticatedRequest;
  req.url = url;
  req.headers = { host: 'xpod.example' };
  req.auth = webId ? { type: 'solid', webId, accountId: 'acct' } as any : undefined;
  if (body !== undefined) req.end(JSON.stringify(body));
  else req.end();
  return req;
}

function createResponse() {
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
  return { response, body: () => JSON.parse(text) as Record<string, any> };
}

describe('grantMatrixRoomContainerAccess', () => {
  it('rejects Pod root, mismatched container, invalid WebID, and unsafe/foreign ACL links', async () => {
    const authFetch = vi.fn(async () => new Response('', { status: 200 }));

    expect(await grantMatrixRoomContainerAccess({
      roomId,
      storage: alicePod,
      roomContainer: alicePod,
      ownerWebId: alice,
      redeemerWebId: bob,
      authFetch,
    })).toEqual({ granted: false, reason: 'room-container-invalid' });

    expect(await grantMatrixRoomContainerAccess({
      roomId,
      storage: alicePod,
      roomContainer: `${alicePod}other-room/`,
      ownerWebId: alice,
      redeemerWebId: bob,
      authFetch,
    })).toEqual({ granted: false, reason: 'room-container-invalid' });

    expect(await grantMatrixRoomContainerAccess({
      roomId,
      storage: alicePod,
      roomContainer,
      ownerWebId: alice,
      redeemerWebId: 'https://user:pass@id.example/bob#me',
      authFetch,
    })).toEqual({ granted: false, reason: 'invalid-webid' });

    // Foreign origin Link rel="acl" is refused.
    const foreignFetch = vi.fn(async () => new Response('', {
      status: 200,
      headers: { Link: '<https://evil.example/.acr>; rel="acl"' },
    }));
    expect(await grantMatrixRoomContainerAccess({
      roomId,
      storage: alicePod,
      roomContainer,
      ownerWebId: alice,
      redeemerWebId: bob,
      authFetch: foreignFetch,
    })).toEqual({ granted: false, reason: 'control-not-own-resource' });
    expect(foreignFetch).toHaveBeenCalledTimes(1);

    // Query-string ACL link is refused.
    const queryFetch = vi.fn(async () => new Response('', {
      status: 200,
      headers: { Link: `<${roomContainer}.acr?foo=1>; rel="acl"` },
    }));
    expect(await grantMatrixRoomContainerAccess({
      roomId,
      storage: alicePod,
      roomContainer,
      ownerWebId: alice,
      redeemerWebId: bob,
      authFetch: queryFetch,
    })).toEqual({ granted: false, reason: 'control-unsafe-uri' });
    expect(queryFetch).toHaveBeenCalledTimes(1);

    // Owner already owns the room: short-circuit without touching ACL.
    authFetch.mockClear();
    expect(await grantMatrixRoomContainerAccess({
      roomId,
      storage: alicePod,
      roomContainer,
      ownerWebId: alice,
      redeemerWebId: alice,
      authFetch,
    })).toEqual({ granted: true });
    expect(authFetch).not.toHaveBeenCalled();
  });

  it('creates a missing room-scoped ACR with If-None-Match: * and never grants Public or Control to invitees', async () => {
    const acrUri = `${roomContainer}.acr`;
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
    const authFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      calls.push({ url, method, headers, body: typeof init?.body === 'string' ? init.body : undefined });
      if (url === roomContainer && method === 'HEAD') {
        return new Response('', {
          status: 200,
          headers: {
            Link: `<http://www.w3.org/ns/ldp#BasicContainer>; rel="type", <${acrUri}>; rel="acl"`,
          },
        });
      }
      if (url === acrUri && method === 'GET') {
        return new Response('', { status: 404 });
      }
      if (url === acrUri && method === 'PUT') {
        return new Response('', { status: 201 });
      }
      return new Response('', { status: 500 });
    });

    const result = await grantMatrixRoomContainerAccess({
      roomId,
      storage: alicePod,
      roomContainer,
      ownerWebId: alice,
      redeemerWebId: bob,
      authFetch,
    });
    expect(result).toEqual({ granted: true, mechanism: 'acp', controlUri: acrUri });

    const put = calls.find(call => call.method === 'PUT');
    expect(put).toBeDefined();
    expect(put!.url).toBe(acrUri);
    expect(put!.headers['if-none-match']).toBe('*');
    expect(put!.body).toContain(`acp:resource <${roomContainer}>`);
    expect(put!.body).toContain('acp:accessControl');
    expect(put!.body).toContain('acp:memberAccessControl');
    expect(put!.body).toContain(`<${alice}>`);
    expect(put!.body).toContain(`<${bob}>`);
    expect(put!.body).not.toContain('PublicAgent');
    expect(put!.body).not.toContain('foaf:Agent');
    // Owner policy retains Control; invitee policy grants Read/Append/Write only — never Control.
    const [ownerSection, bobPolicySection = ''] = put!.body!.split(`acp:agent <${alice}>.`);
    expect(ownerSection).toContain('acl:Read, acl:Write, acl:Control');
    expect(bobPolicySection).toContain('acl:Read, acl:Append, acl:Write');
    expect(bobPolicySection).not.toContain('acl:Control');
  });

  it('merges into an existing ACR preserving owner/existing members and skips rewrite on idempotent retry', async () => {
    const acrUri = `${roomContainer}.acr`;
    let storedAcr = [
      '@prefix acp: <http://www.w3.org/ns/solid/acp#>.',
      '@prefix acl: <http://www.w3.org/ns/auth/acl#>.',
      '',
      `<${acrUri}#acr> a acp:AccessControlResource;`,
      `  acp:resource <${roomContainer}>;`,
      `  acp:accessControl <${acrUri}#owner>;`,
      `  acp:memberAccessControl <${acrUri}#owner>.`,
      `<${acrUri}#owner> a acp:AccessControl; acp:apply <${acrUri}#ownerPolicy>.`,
      `<${acrUri}#ownerPolicy> a acp:Policy; acp:allow acl:Read, acl:Write, acl:Control; acp:anyOf <${acrUri}#ownerMatcher>.`,
      `<${acrUri}#ownerMatcher> a acp:Matcher; acp:agent <${alice}>.`,
      '',
    ].join('\n');
    let putCount = 0;

    const putHeaders: Array<string | null> = [];
    const authFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === roomContainer && method === 'HEAD') {
        return new Response('', {
          status: 200,
          headers: { Link: `<${acrUri}>; rel="acl"` },
        });
      }
      if (url === acrUri && method === 'GET') {
        return new Response(storedAcr, {
          status: 200,
          headers: { 'Content-Type': 'text/turtle', ETag: '"v1"' },
        });
      }
      if (url === acrUri && method === 'PUT') {
        putCount += 1;
        putHeaders.push(new Headers(init?.headers).get('If-Match'));
        storedAcr = typeof init?.body === 'string' ? init.body : storedAcr;
        return new Response(null, { status: 205 });
      }
      return new Response('', { status: 500 });
    });

    const first = await grantMatrixRoomContainerAccess({
      roomId,
      storage: alicePod,
      roomContainer,
      ownerWebId: alice,
      redeemerWebId: bob,
      authFetch,
    });
    expect(first).toEqual({ granted: true, mechanism: 'acp', controlUri: acrUri });
    expect(putCount).toBe(1);
    expect(putHeaders[0]).toBe('"v1"');
    expect(storedAcr).toContain(alice);
    expect(storedAcr).toContain(bob);
    expect(storedAcr).not.toContain('PublicAgent');

    // Second grant for Bob is a no-op (no extra PUT).
    const repeat = await grantMatrixRoomContainerAccess({
      roomId,
      storage: alicePod,
      roomContainer,
      ownerWebId: alice,
      redeemerWebId: bob,
      authFetch,
    });
    expect(repeat).toEqual({ granted: true, mechanism: 'acp', controlUri: acrUri });
    expect(putCount).toBe(1);

    // Granting Carol keeps Bob and Alice intact.
    const secondMember = await grantMatrixRoomContainerAccess({
      roomId,
      storage: alicePod,
      roomContainer,
      ownerWebId: alice,
      redeemerWebId: carol,
      authFetch,
    });
    expect(secondMember).toEqual({ granted: true, mechanism: 'acp', controlUri: acrUri });
    expect(putCount).toBe(2);
    expect(storedAcr).toContain(alice);
    expect(storedAcr).toContain(bob);
    expect(storedAcr).toContain(carol);
  });

  it('sends conditional If-Match on the first ACR PUT and fails closed on 412 without retrying', async () => {
    const acrUri = `${roomContainer}.acr`;
    const storedAcr = [
      '@prefix acp: <http://www.w3.org/ns/solid/acp#>.',
      '@prefix acl: <http://www.w3.org/ns/auth/acl#>.',
      `<${acrUri}#acr> a acp:AccessControlResource; acp:resource <${roomContainer}>.`,
    ].join('\n');
    const puts: Array<string | null> = [];
    const authFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === roomContainer && method === 'HEAD') {
        return new Response('', { status: 200, headers: { Link: `<${acrUri}>; rel="acl"` } });
      }
      if (url === acrUri && method === 'GET') {
        return new Response(storedAcr, {
          status: 200,
          headers: { 'Content-Type': 'text/turtle', ETag: '"etag-42"' },
        });
      }
      if (url === acrUri && method === 'PUT') {
        puts.push(new Headers(init?.headers).get('If-Match'));
        return new Response('', { status: 412 });
      }
      return new Response('', { status: 500 });
    });

    const result = await grantMatrixRoomContainerAccess({
      roomId,
      storage: alicePod,
      roomContainer,
      ownerWebId: alice,
      redeemerWebId: bob,
      authFetch,
    });
    expect(result).toEqual({ granted: false, reason: 'control-concurrent-modification' });
    expect(puts).toEqual(['"etag-42"']);
  });

  it('refuses to mutate an ACR that targets a different/parent resource', async () => {
    const acrUri = `${roomContainer}.acr`;
    const parentAcr = [
      '@prefix acp: <http://www.w3.org/ns/solid/acp#>.',
      '@prefix acl: <http://www.w3.org/ns/auth/acl#>.',
      `<${acrUri}#acr> a acp:AccessControlResource; acp:resource <${alicePod}>.`,
    ].join('\n');
    const authFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === roomContainer && method === 'HEAD') {
        return new Response('', { status: 200, headers: { Link: `<${acrUri}>; rel="acl"` } });
      }
      if (url === acrUri && method === 'GET') {
        return new Response(parentAcr, { status: 200, headers: { 'Content-Type': 'text/turtle' } });
      }
      return new Response('', { status: 500 });
    });

    const result = await grantMatrixRoomContainerAccess({
      roomId,
      storage: alicePod,
      roomContainer,
      ownerWebId: alice,
      redeemerWebId: bob,
      authFetch,
    });
    expect(result).toEqual({ granted: false, reason: 'control-not-own-resource' });
    expect(authFetch.mock.calls.some(([, init]) => (init?.method ?? 'GET').toUpperCase() === 'PUT')).toBe(false);
  });
});

describe('createOwnerRoomMemberAccessGranter wired into registerMatrixInviteRoutes', () => {
  function createStoreMock(overrides: Partial<MatrixStore> = {}): MatrixStore {
    return {
      getAccount: vi.fn(async ctx => ({
        userId: ctx.webId === alice ? aliceMxid : bobMxid,
        deviceId: 'DEV1',
      })),
      createRoom: vi.fn(),
      joinRoom: vi.fn(async () => ({ roomId })),
      inviteUser: vi.fn(async () => undefined),
      leaveRoom: vi.fn(),
      sendEvent: vi.fn(),
      setState: vi.fn(),
      sync: vi.fn(),
      listJoinedRooms: vi.fn(async () => []),
      getMembers: vi.fn(async () => []),
      listMessages: vi.fn(),
      getEvent: vi.fn(),
      getState: vi.fn(async (_r, type) => {
        if (type === 'm.room.create') return { creator: aliceMxid };
        if (type === 'm.room.name') return { name: 'Team Room' };
        throw new MatrixError(404, 'M_NOT_FOUND', 'State not found');
      }),
      ...overrides,
    };
  }

  it('calls inviteUser BEFORE grantContainerAccess, then joins as redeemer with storageBinding', async () => {
    const order: string[] = [];
    const ownerFetch = vi.fn() as unknown as typeof fetch;
    const podAccess: PodAccessFetchProvider = {
      getPodFetch: vi.fn(async () => ownerFetch),
    };
    const grantContainerAccess = vi.fn(async () => {
      order.push('grantContainerAccess');
      return {
        granted: true,
        mechanism: 'acp' as const,
        controlUri: `${roomContainer}.acr`,
      };
    });
    const store = createStoreMock({
      inviteUser: vi.fn(async () => {
        order.push('inviteUser');
      }),
      joinRoom: vi.fn(async () => {
        order.push('joinRoom');
        return { roomId };
      }),
    });
    const inviteStore = new InMemoryMatrixRoomInviteStore(() => 10_000);
    const { server, routes } = createMockServer();

    const grantRoomMemberAccess = createOwnerRoomMemberAccessGranter({
      podAccess,
      matrixStore: store,
      serverName: 'xpod.example',
      grantContainerAccess,
    });
    registerMatrixInviteRoutes(server, {
      store,
      inviteStore,
      baseUrl: 'https://xpod.example',
      resolvePodUrl: async webId => (webId === alice ? alicePod : bobPod),
      grantRoomMemberAccess,
    });

    const { token } = await inviteStore.createInvite({
      storage: alicePod,
      roomId,
      roomName: 'Team Room',
      creatorWebId: alice,
      joinMode: 'auto_grant',
      maxUses: 5,
      expiresInSeconds: 3600,
    });

    const redeem = createResponse();
    await routes['POST /api/matrix/invites/:token/redeem'].handler(
      createRequest(`/api/matrix/invites/${encodeURIComponent(token)}/redeem`, {}, bob),
      redeem.response,
      { token: encodeURIComponent(token) },
    );
    expect(redeem.response.statusCode).toBe(200);
    expect(redeem.body()).toMatchObject({
      roomId,
      status: 'joined',
      storageBinding: binding,
    });
    expect(order).toEqual(['inviteUser', 'grantContainerAccess', 'joinRoom']);

    expect(podAccess.getPodFetch).toHaveBeenCalledWith(alice, {
      podBaseUrl: alicePod,
      taskCredential: { ownerGrant: true },
    });
    expect(grantContainerAccess).toHaveBeenCalledWith({
      roomId,
      storage: alicePod,
      roomContainer,
      ownerWebId: alice,
      redeemerWebId: bob,
      authFetch: ownerFetch,
    });
    expect(store.inviteUser).toHaveBeenCalledWith(
      roomId,
      bobMxid,
      expect.objectContaining({
        webId: alice,
        podUrl: alicePod,
        roomStorage: alicePod,
        roomContainer,
        auth: expect.objectContaining({
          type: 'solid',
          webId: alice,
          viaGatewayApiKey: true,
          internalInvocation: true,
          taskCredential: { ownerGrant: true },
        }),
      }),
      bob,
    );
    expect(store.joinRoom).toHaveBeenCalledWith(
      roomId,
      expect.objectContaining({
        webId: bob,
        roomStorage: alicePod,
        roomContainer,
      }),
    );
  });

  it('falls back safely to pending_acl on missing owner grant, rejected grant, ACL failure, or inviteUser 403', async () => {
    const scenarios: Array<{
      name: string;
      podAccess: PodAccessFetchProvider;
      grantContainerAccess?: typeof grantMatrixRoomContainerAccess;
      inviteUser?: MatrixStore['inviteUser'];
    }> = [
      {
        name: 'missing owner grant',
        podAccess: { getPodFetch: vi.fn(async () => undefined) },
      },
      {
        name: 'rejected owner grant',
        podAccess: {
          getPodFetch: vi.fn(async () => {
            throw new Error('pod_interface_key_rejected:401');
          }),
        },
      },
      {
        name: 'container ACL declined',
        podAccess: { getPodFetch: vi.fn(async () => vi.fn() as unknown as typeof fetch) },
        grantContainerAccess: vi.fn(async () => ({ granted: false, reason: 'control-undiscoverable' })),
      },
      {
        name: 'inviteUser denied',
        podAccess: { getPodFetch: vi.fn(async () => vi.fn() as unknown as typeof fetch) },
        grantContainerAccess: vi.fn(async () => ({ granted: true, mechanism: 'acp' as const, controlUri: `${roomContainer}.acr` })),
        inviteUser: vi.fn(async () => {
          throw new MatrixError(403, 'M_FORBIDDEN', 'Denied');
        }),
      },
    ];

    for (const scenario of scenarios) {
      const store = createStoreMock({
        ...(scenario.inviteUser ? { inviteUser: scenario.inviteUser } : {}),
      });
      const inviteStore = new InMemoryMatrixRoomInviteStore(() => 10_000);
      const { server, routes } = createMockServer();
      registerMatrixInviteRoutes(server, {
        store,
        inviteStore,
        baseUrl: 'https://xpod.example',
        resolvePodUrl: async webId => (webId === alice ? alicePod : bobPod),
        grantRoomMemberAccess: createOwnerRoomMemberAccessGranter({
          podAccess: scenario.podAccess,
          matrixStore: store,
          serverName: 'xpod.example',
          ...(scenario.grantContainerAccess ? { grantContainerAccess: scenario.grantContainerAccess } : {}),
        }),
      });
      const { token } = await inviteStore.createInvite({
        storage: alicePod,
        roomId,
        creatorWebId: alice,
        joinMode: 'auto_grant',
      });
      const res = createResponse();
      await routes['POST /api/matrix/invites/:token/redeem'].handler(
        createRequest(`/api/matrix/invites/${encodeURIComponent(token)}/redeem`, {}, bob),
        res.response,
        { token: encodeURIComponent(token) },
      );
      expect(res.response.statusCode, scenario.name).toBe(200);
      expect(res.body().status, scenario.name).toBe('pending_acl');
      expect(res.body().storageBinding, scenario.name).toBeUndefined();
      expect(store.joinRoom, scenario.name).not.toHaveBeenCalled();
      if (scenario.name === 'inviteUser denied' && scenario.grantContainerAccess) {
        expect(scenario.grantContainerAccess).not.toHaveBeenCalled();
      }
    }
  });

  it('wires createOwnerRoomMemberAccessGranter into registerMatrixInviteRoutes in routes.ts', () => {
    const routesSource = readFileSync(path.resolve('src/api/container/routes.ts'), 'utf8');
    expect(routesSource).toContain('createOwnerRoomMemberAccessGranter({');
    expect(routesSource).toMatch(/registerMatrixInviteRoutes\(server,\s*\{[\s\S]*?grantRoomMemberAccess[\s\S]*?\}\);/);
  });
});
