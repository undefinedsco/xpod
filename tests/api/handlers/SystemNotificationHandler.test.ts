import { createDecipheriv, createECDH, createPublicKey, createVerify, hkdfSync, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiServer } from '../../../src/api/ApiServer';
import type { AuthContext } from '../../../src/api/auth/AuthContext';
import type { AuthMiddleware } from '../../../src/api/middleware/AuthMiddleware';
import { registerSystemNotificationRoutes } from '../../../src/api/handlers/SystemNotificationHandler';
import {
  buildVapidAuthorizationHeader,
  encryptWebPushPayload,
  generateVapidKeyPair,
  validateWebPushEndpoint,
} from '../../../src/notifications/WebPushChannel';

function createFakeSubscriberKeys() {
  const ecdh = createECDH('prime256v1');
  const pub = ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    ecdh,
    p256dh: pub.toString('base64url'),
    auth: auth.toString('base64url'),
    pubRaw: pub,
    authRaw: auth,
  };
}

/** Independent RFC 8291 decryptor proving wire compatibility of encryptWebPushPayload. */
function decryptRfc8291Payload(
  wire: Buffer,
  subscriber: ReturnType<typeof createFakeSubscriberKeys>,
): string {
  const salt = wire.subarray(0, 16);
  const rs = wire.readUInt32BE(16);
  expect(rs).toBe(4096);
  const idLen = wire.readUInt8(20);
  expect(idLen).toBe(65);
  const asPublic = wire.subarray(21, 21 + idLen);
  const ciphertextWithTag = wire.subarray(21 + idLen);
  const ciphertext = ciphertextWithTag.subarray(0, ciphertextWithTag.length - 16);
  const tag = ciphertextWithTag.subarray(ciphertextWithTag.length - 16);

  const ecdhSecret = subscriber.ecdh.computeSecret(asPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), subscriber.pubRaw, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', ecdhSecret, subscriber.authRaw, keyInfo, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12));

  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(tag);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  // Strip trailing 0x00 padding and 0x02 final delimiter
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0x00) end -= 1;
  expect(padded[end]).toBe(0x02);
  return padded.subarray(0, end).toString('utf8');
}

describe('SystemNotificationHandler (Web Push + Email)', () => {
  const servers: ApiServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop();
    }
  });

  it('produces verifiable RFC 8292 VAPID ES256 JWTs and RFC 8291 aes128gcm ciphertext', () => {
    const vapidKeys = generateVapidKeyPair();
    const header = buildVapidAuthorizationHeader({
      audience: 'https://fcm.googleapis.com',
      subject: 'mailto:noreply@undefineds.cn',
      vapidKeys,
      nowSeconds: 1_700_000_000,
    });
    expect(header.startsWith('vapid t=')).toBe(true);
    const match = /^vapid t=([^,]+), k=(.+)$/.exec(header);
    expect(match).not.toBeNull();
    const [jwtHeader, jwtPayload, jwtSig] = match![1]!.split('.');
    const pubRaw = Buffer.from(vapidKeys.publicKey, 'base64url');
    const publicKeyObj = createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: pubRaw.subarray(1, 33).toString('base64url'),
        y: pubRaw.subarray(33, 65).toString('base64url'),
      },
      format: 'jwk',
    });
    const verifier = createVerify('SHA256');
    verifier.update(`${jwtHeader}.${jwtPayload}`);
    verifier.end();
    expect(verifier.verify({ key: publicKeyObj, dsaEncoding: 'ieee-p1363' }, Buffer.from(jwtSig!, 'base64url'))).toBe(true);

    // RFC 8291 encrypt -> decrypt roundtrip
    const subscriber = createFakeSubscriberKeys();
    const plaintext = JSON.stringify({ kind: 'approval_required', title: 'Approve deploy', body: 'Worker ready' });
    const encrypted = encryptWebPushPayload({
      plaintext,
      userPublicKeyBase64Url: subscriber.p256dh,
      userAuthBase64Url: subscriber.auth,
    });
    expect(decryptRfc8291Payload(encrypted, subscriber)).toBe(plaintext);
  });

  it('blocks SSRF/private/insecure Web Push endpoints', () => {
    expect(() => validateWebPushEndpoint('http://push.example/sub')).toThrow(/https/i);
    expect(() => validateWebPushEndpoint('https://127.0.0.1/sub')).toThrow(/public/i);
    expect(() => validateWebPushEndpoint('https://localhost:3000/sub')).toThrow(/public/i);
    expect(() => validateWebPushEndpoint('https://10.0.0.5/sub')).toThrow(/public/i);
    expect(() => validateWebPushEndpoint('https://xpod-api.ns.svc.cluster.local/sub')).toThrow(/public/i);
    expect(validateWebPushEndpoint('https://web.push.apple.com/QABC123').hostname).toBe('web.push.apple.com');
  });

  it('serves VAPID key, isolates subscriptions per WebID, dispatches Web Push + opt-in email, and prunes 410 Gone', async () => {
    const sentPushes: Array<{ url: string; headers: Headers; body: Buffer }> = [];
    const sentEmails: Array<{ recipient: string; subject: string; text: string }> = [];
    let pushStatus = 201;

    const fakeAuthMiddleware = {
      process: async (
        req: { headers: Record<string, string | undefined>; auth?: AuthContext },
        res: { writeHead(status: number, headers: Record<string, string>): void; end(body: string): void },
      ) => {
        const bearer = req.headers.authorization;
        if (bearer === 'Bearer alice') {
          req.auth = { type: 'solid', webId: 'https://id.example/alice/profile/card#me' };
          return true;
        }
        if (bearer === 'Bearer bob') {
          req.auth = { type: 'solid', webId: 'https://id.example/bob/profile/card#me' };
          return true;
        }
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return false;
      },
    } as unknown as AuthMiddleware;

    const server = new ApiServer({ port: 0, host: '127.0.0.1', authMiddleware: fakeAuthMiddleware });
    const runtime = registerSystemNotificationRoutes(server, {
      publicOrigin: 'https://id.undefineds.cn',
      sendEmail: async (msg) => { sentEmails.push(msg); },
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        sentPushes.push({
          url: String(input),
          headers,
          body: Buffer.from(init?.body as Uint8Array),
        });
        return new Response(null, { status: pushStatus });
      }) as unknown as typeof fetch,
    });
    await server.start();
    servers.push(server);
    const port = (server as unknown as { server: { address(): { port: number } } }).server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Public VAPID key endpoint works without auth.
    const vapidRes = await fetch(`${baseUrl}/v1/notifications/push/vapid-public-key`);
    expect(vapidRes.status).toBe(200);
    const vapid = await vapidRes.json() as { supported: boolean; publicKey: string };
    expect(vapid.supported).toBe(true);
    expect(Buffer.from(vapid.publicKey, 'base64url').length).toBe(65);

    // 2. Subscriptions require Solid auth.
    const unauthRes = await fetch(`${baseUrl}/v1/notifications/push/subscriptions`);
    expect(unauthRes.status).toBe(401);

    // 3. Alice registers a Web Push subscription (iOS Safari endpoint).
    const subscriber = createFakeSubscriberKeys();
    const subRes = await fetch(`${baseUrl}/v1/notifications/push/subscriptions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer alice' },
      body: JSON.stringify({
        endpoint: 'https://web.push.apple.com/QTestSubscription1',
        keys: { p256dh: subscriber.p256dh, auth: subscriber.auth },
        deviceLabel: 'iPhone 16 Pro',
      }),
    });
    expect(subRes.status).toBe(200);

    // Bob cannot see Alice's subscription.
    const bobList = await (await fetch(`${baseUrl}/v1/notifications/push/subscriptions`, {
      headers: { Authorization: 'Bearer bob' },
    })).json() as { subscriptions: unknown[] };
    expect(bobList.subscriptions).toEqual([]);

    // 4. Alice enables optional email notifications.
    const prefRes = await fetch(`${baseUrl}/v1/notifications/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer alice' },
      body: JSON.stringify({
        email: { enabled: true, address: 'alice@example.com', events: ['approval_required', 'run_failed'] },
      }),
    });
    expect(prefRes.status).toBe(200);

    // 5. Alice triggers a test notification -> receives BOTH encrypted Web Push AND email!
    const testRes = await fetch(`${baseUrl}/v1/notifications/test`, {
      method: 'POST',
      headers: { Authorization: 'Bearer alice' },
    });
    expect(testRes.status).toBe(200);
    expect(sentPushes).toHaveLength(1);
    expect(sentPushes[0]!.headers.get('content-encoding')).toBe('aes128gcm');
    expect(sentPushes[0]!.headers.get('authorization')?.startsWith('vapid t=')).toBe(true);
    const decrypted = JSON.parse(decryptRfc8291Payload(sentPushes[0]!.body, subscriber)) as { kind: string; title: string };
    expect(decrypted).toMatchObject({ kind: 'test', title: 'Xpod notifications active' });
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]!.recipient).toBe('alice@example.com');

    // 6. When push service returns 410 Gone, subscription is automatically pruned.
    pushStatus = 410;
    const results = await runtime.dispatcher.dispatch('https://id.example/alice/profile/card#me', {
      kind: 'approval_required',
      title: 'Approval needed',
      body: 'Approve production push?',
      priority: 'high',
      createdAt: Date.now(),
    });
    expect(results.find((r) => r.channelId === 'webpush')).toMatchObject({ attempted: 1, delivered: 0, failed: 1 });
    expect(results.find((r) => r.channelId === 'email')).toMatchObject({ attempted: 1, delivered: 1, failed: 0 });
    expect(await runtime.webPush.store.listByWebId('https://id.example/alice/profile/card#me')).toEqual([]);
  });
});
