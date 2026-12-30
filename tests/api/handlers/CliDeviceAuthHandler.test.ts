import { afterEach, describe, expect, it } from 'vitest';
import { ApiServer } from '../../../src/api/ApiServer';
import type { AuthMiddleware } from '../../../src/api/middleware/AuthMiddleware';
import {
  CLI_DEVICE_AUTH_BASE_PATH,
  registerCliDeviceAuthRoutes,
  renderDeviceApprovalPage,
} from '../../../src/api/handlers/CliDeviceAuthHandler';
import { MemoryCliDeviceAuthStore } from '../../../src/api/handlers/CliDeviceAuthStore';
import { hashInviteToken, MemoryCliDeviceInviteStore } from '../../../src/api/handlers/CliDeviceInviteStore';
import type { AuthContext } from '../../../src/api/auth/AuthContext';

describe('CliDeviceAuthHandler', () => {
  const servers: ApiServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop();
    }
  });

  async function startTestServer(options?: {
    now?: () => number;
    ownedWebIds?: Set<string>;
    authByHeader?: Record<string, AuthContext>;
  }) {
    const store = new MemoryCliDeviceAuthStore({ now: options?.now });
    const inviteStore = new MemoryCliDeviceInviteStore({ now: options?.now });
    const owned = options?.ownedWebIds ?? new Set(['https://id.example/alice/profile/card#me']);
    const authMiddleware = {
      process: async (req: { headers: Record<string, string | string[] | undefined>; auth?: AuthContext }) => {
        const header = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
        if (header && options?.authByHeader?.[header]) {
          req.auth = options.authByHeader[header];
        }
        return true;
      },
    } as unknown as AuthMiddleware;
    const server = new ApiServer({ port: 0, host: '127.0.0.1', authMiddleware });
    registerCliDeviceAuthRoutes(server, {
      publicBaseUrl: 'https://id.example',
      solidBaseUrl: 'https://id.example',
      store,
      inviteStore,
      verifyAccountOwnsWebId: async ({ webId, authorizationHeader }) =>
        authorizationHeader === 'CSS-Account-Token valid-token' && owned.has(webId),
    });
    await server.start();
    servers.push(server);
    const port = (server as unknown as { server: { address(): { port: number } } }).server.address().port;
    return { baseUrl: `http://127.0.0.1:${port}`, store, inviteStore };
  }

  it('renders mobile-friendly approval HTML and escapes host/userCode', () => {
    const html = renderDeviceApprovalPage({
      serviceHost: 'id.example"><script>alert(1)</script>',
      initialUserCode: 'ABCD-EFGH" onclick="x()',
    });
    expect(html).toContain('Authorize Device');
    expect(html).toContain('--bg: #f7f4ed');
    expect(html).toContain('--primary: #563e84');
    expect(html).toContain('<form id="signin-box"');
    expect(html).toContain('id="pod-select"');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('ABCD-EFGH&quot; onclick=&quot;x()');
  });

  it('issues device code, verifies owner on approve, and enforces strict one-time token consumption', async () => {
    let clock = 1_700_000_000_000;
    const { baseUrl } = await startTestServer({ now: () => clock });

    const codeRes = await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceName: 'Mac-mini', deviceRole: 'workstation', hostname: 'mac-mini.local' }),
    });
    expect(codeRes.status).toBe(200);
    const issued = await codeRes.json() as {
      deviceCode: string;
      userCode: string;
      verificationUri: string;
      verificationUriComplete: string;
      expiresIn: number;
      interval: number;
    };
    expect(issued.deviceCode.length).toBeGreaterThan(20);
    expect(issued.userCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(issued.verificationUri).toBe('https://id.example/v1/auth/device');
    expect(issued.verificationUriComplete).toContain(`user_code=${encodeURIComponent(issued.userCode)}`);

    // Approval page serves 200 HTML with no-store.
    const pageRes = await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}?user_code=${issued.userCode}`);
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers.get('cache-control')).toBe('no-store');
    expect(pageRes.headers.get('x-frame-options')).toBe('DENY');

    // Info lookup normalizes case and strips hyphens.
    const rawNoHyphen = issued.userCode.replace('-', '').toLowerCase();
    const infoRes = await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/info?user_code=${rawNoHyphen}`);
    expect(infoRes.status).toBe(200);
    const info = await infoRes.json() as { deviceName: string; deviceRole: string; hostname: string; userCode: string };
    expect(info).toMatchObject({
      deviceName: 'Mac-mini',
      deviceRole: 'workstation',
      hostname: 'mac-mini.local',
      userCode: issued.userCode,
    });

    // Polling before approval returns authorization_pending, then slow_down if polled too quickly.
    const poll1 = await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceCode: issued.deviceCode }),
    });
    expect(await poll1.json()).toEqual({ status: 'authorization_pending', interval: 5 });

    clock += 1_000; // Too fast (< 5s)
    const poll2 = await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceCode: issued.deviceCode }),
    });
    expect(await poll2.json()).toEqual({ status: 'slow_down', interval: 10 });

    // Approval without valid session owning webId is rejected with 403.
    const forgedApprove = await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'CSS-Account-Token wrong-token' },
      body: JSON.stringify({
        userCode: issued.userCode,
        webId: 'https://id.example/alice/profile/card#me',
        clientId: 'cid-1',
        clientSecret: 'csec-1',
      }),
    });
    expect(forgedApprove.status).toBe(403);

    // Valid owner approves.
    const approveRes = await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'CSS-Account-Token valid-token' },
      body: JSON.stringify({
        userCode: issued.userCode,
        webId: 'https://id.example/alice/profile/card#me',
        podUrl: 'https://pod.example/alice/',
        clientId: 'cid-1',
        clientSecret: 'csec-1',
      }),
    });
    expect(approveRes.status).toBe(200);

    // First token poll receives the minted credentials.
    const poll3 = await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceCode: issued.deviceCode }),
    });
    expect(await poll3.json()).toEqual({
      status: 'approved',
      baseUrl: 'https://id.example/',
      webId: 'https://id.example/alice/profile/card#me',
      podUrl: 'https://pod.example/alice/',
      clientId: 'cid-1',
      clientSecret: 'csec-1',
    });

    // Second token poll MUST NOT replay credentials.
    const poll4 = await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceCode: issued.deviceCode }),
    });
    expect(await poll4.json()).toEqual({ status: 'expired_token' });
  });

  it('handles explicit deny and TTL expiration cleanly', async () => {
    let clock = 1_700_000_000_000;
    const { baseUrl } = await startTestServer({ now: () => clock });

    const c1 = await (await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceRole: 'controller' }),
    })).json() as { deviceCode: string; userCode: string };

    const denyRes = await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/deny`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userCode: c1.userCode }),
    });
    expect(denyRes.status).toBe(200);

    const deniedPoll = await (await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceCode: c1.deviceCode }),
    })).json();
    expect(deniedPoll).toEqual({ status: 'access_denied' });

    const c2 = await (await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })).json() as { deviceCode: string; userCode: string };
    clock += 601_000;
    const expiredPoll = await (await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceCode: c2.deviceCode }),
    })).json();
    expect(expiredPoll).toEqual({ status: 'expired_token' });
  });

  it('issues hashed single-use device invites, blocks replay/wrong-owner approval, and supports revoke & TTL', async () => {
    let clock = 1_700_000_000_000;
    const aliceWebId = 'https://id.example/alice/profile/card#me';
    const bobWebId = 'https://id.example/bob/profile/card#me';
    const alicePod = 'https://pod.example/alice/';
    const { baseUrl } = await startTestServer({
      now: () => clock,
      ownedWebIds: new Set([aliceWebId, bobWebId]),
      authByHeader: {
        'Bearer alice-solid': { type: 'solid', webId: aliceWebId, requestedPodUrl: alicePod },
        'Bearer bob-solid': { type: 'solid', webId: bobWebId, requestedPodUrl: 'https://pod.example/bob/' },
        'Bearer inv-token': { type: 'solid', webId: aliceWebId, internalInvocation: true },
      },
    });

    // Unauthenticated or internal invocation tokens cannot create invites.
    const unauth = await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/invite`, { method: 'POST' });
    expect(unauth.status).toBe(403);
    const invBlocked = await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/invite`, {
      method: 'POST',
      headers: { Authorization: 'Bearer inv-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(invBlocked.status).toBe(403);

    // Owner creates a short-lived invite.
    const createRes = await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/invite`, {
      method: 'POST',
      headers: { Authorization: 'Bearer alice-solid', 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceName: 'Mac-mini', deviceRole: 'workstation', expiresInSeconds: 300 }),
    });
    expect(createRes.status).toBe(200);
    const created = await createRes.json() as {
      invite: { id: string; inviteToken: string; webId: string; podUrl: string; expiresIn: number };
      joinCommand: string;
    };
    expect(created.invite.inviteToken.startsWith('xpod_join_v1_')).toBe(true);
    expect(created.invite.expiresIn).toBe(300);
    expect(created.joinCommand).toContain(created.invite.inviteToken);

    // List never exposes raw inviteToken or tokenHash.
    const listRes = await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/invites`, {
      headers: { Authorization: 'Bearer alice-solid' },
    });
    expect(listRes.status).toBe(200);
    const listBody = await listRes.text();
    expect(listBody).toContain(created.invite.id);
    expect(listBody).not.toContain(created.invite.inviteToken);
    expect(listBody).not.toContain(hashInviteToken(created.invite.inviteToken));

    // Machine 2 redeems invite once -> owner-bound pending device code.
    const joinRes = await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inviteToken: created.invite.inviteToken, hostname: 'mini.local' }),
    });
    expect(joinRes.status).toBe(200);
    const joined = await joinRes.json() as {
      deviceCode: string; userCode: string; expectedWebId: string; expectedPodUrl: string; inviteBound: boolean;
    };
    expect(joined.inviteBound).toBe(true);
    expect(joined.expectedWebId).toBe(aliceWebId);
    expect(joined.expectedPodUrl).toBe(alicePod);

    // Replaying the same invite token MUST fail.
    const replayRes = await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inviteToken: created.invite.inviteToken }),
    });
    expect(replayRes.status).toBe(404);

    // Wrong owner cannot approve an invite-bound session (even with a valid account token for their own WebID).
    const wrongOwner = await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/approve`, {
      method: 'POST',
      headers: { Authorization: 'CSS-Account-Token valid-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ userCode: joined.userCode, webId: bobWebId, clientId: 'cid-b', clientSecret: 'sec-b' }),
    });
    expect(wrongOwner.status).toBe(403);

    // Wrong Pod cannot approve an invite-bound session.
    const wrongPod = await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/approve`, {
      method: 'POST',
      headers: { Authorization: 'CSS-Account-Token valid-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userCode: joined.userCode,
        webId: aliceWebId,
        podUrl: 'https://pod.example/other/',
        clientId: 'cid-a',
        clientSecret: 'sec-a',
      }),
    });
    expect(wrongPod.status).toBe(403);

    // Inviting owner approves via account session and Machine 2 collects its fresh per-device credential once.
    const approveOk = await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/approve`, {
      method: 'POST',
      headers: { Authorization: 'CSS-Account-Token valid-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ userCode: joined.userCode, webId: aliceWebId, clientId: 'cid-a', clientSecret: 'sec-a' }),
    });
    expect(approveOk.status).toBe(200);
    const tokenRes = await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceCode: joined.deviceCode }),
    });
    expect(await tokenRes.json()).toEqual({
      status: 'approved',
      baseUrl: 'https://id.example/',
      webId: aliceWebId,
      podUrl: alicePod,
      clientId: 'cid-a',
      clientSecret: 'sec-a',
    });

    // Revoke works; other owner cannot revoke.
    const revCreate = await (await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/invite`, {
      method: 'POST',
      headers: { Authorization: 'Bearer alice-solid', 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiresInSeconds: 60 }),
    })).json() as { invite: { id: string; inviteToken: string } };
    expect((await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/invite/${revCreate.invite.id}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer bob-solid' },
    })).status).toBe(404);
    expect((await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/invite/${revCreate.invite.id}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer alice-solid' },
    })).status).toBe(204);
    expect((await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inviteToken: revCreate.invite.inviteToken }),
    })).status).toBe(404);

    // TTL expiration invalidates unconsumed invites.
    const ttlCreate = await (await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/invite`, {
      method: 'POST',
      headers: { Authorization: 'Bearer alice-solid', 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiresInSeconds: 60 }),
    })).json() as { invite: { inviteToken: string } };
    clock += 61_000;
    expect((await fetch(`${baseUrl}${CLI_DEVICE_AUTH_BASE_PATH}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inviteToken: ttlCreate.invite.inviteToken }),
    })).status).toBe(404);
  });
});
