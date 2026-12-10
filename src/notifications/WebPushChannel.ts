import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  createSign,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  ChannelDeliveryResult,
  SystemNotificationChannel,
  SystemNotificationEvent,
} from './SystemNotificationChannel';

export interface VapidKeyPair {
  /** Base64url-encoded 65-byte uncompressed P-256 public key (applicationServerKey). */
  readonly publicKey: string;
  /** Base64url-encoded 32-byte raw P-256 private scalar. */
  readonly privateKey: string;
}

export interface WebPushSubscriptionRecord {
  readonly webId: string;
  readonly endpoint: string;
  readonly keys: {
    readonly p256dh: string;
    readonly auth: string;
  };
  readonly deviceLabel?: string;
  readonly createdAt: number;
}

export interface WebPushSubscriptionStore {
  upsert(record: WebPushSubscriptionRecord): Promise<void>;
  listByWebId(webId: string): Promise<WebPushSubscriptionRecord[]>;
  remove(webId: string, endpoint: string): Promise<boolean>;
}

export class MemoryWebPushSubscriptionStore implements WebPushSubscriptionStore {
  private readonly byWebId = new Map<string, Map<string, WebPushSubscriptionRecord>>();

  public async upsert(record: WebPushSubscriptionRecord): Promise<void> {
    let userMap = this.byWebId.get(record.webId);
    if (!userMap) {
      userMap = new Map();
      this.byWebId.set(record.webId, userMap);
    }
    userMap.set(record.endpoint, record);
  }

  public async listByWebId(webId: string): Promise<WebPushSubscriptionRecord[]> {
    return [...(this.byWebId.get(webId)?.values() ?? [])];
  }

  public async remove(webId: string, endpoint: string): Promise<boolean> {
    return this.byWebId.get(webId)?.delete(endpoint) ?? false;
  }
}

export class FileWebPushSubscriptionStore implements WebPushSubscriptionStore {
  private readonly filePath: string;
  private readonly memory = new MemoryWebPushSubscriptionStore();
  private loaded = false;

  public constructor(filePath: string) {
    this.filePath = filePath;
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      if (!fs.existsSync(this.filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as WebPushSubscriptionRecord[];
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item?.webId && item?.endpoint && item?.keys?.p256dh && item?.keys?.auth) {
            void this.memory.upsert(item);
          }
        }
      }
    } catch {
      // Ignore corrupt file and start clean on next write.
    }
  }

  private async persist(): Promise<void> {
    const all: WebPushSubscriptionRecord[] = [];
    const internal = (this.memory as unknown as { byWebId: Map<string, Map<string, WebPushSubscriptionRecord>> }).byWebId;
    for (const userMap of internal.values()) {
      for (const rec of userMap.values()) all.push(rec);
    }
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.filePath, JSON.stringify(all, null, 2), { mode: 0o600 });
  }

  public async upsert(record: WebPushSubscriptionRecord): Promise<void> {
    this.ensureLoaded();
    await this.memory.upsert(record);
    await this.persist();
  }

  public async listByWebId(webId: string): Promise<WebPushSubscriptionRecord[]> {
    this.ensureLoaded();
    return this.memory.listByWebId(webId);
  }

  public async remove(webId: string, endpoint: string): Promise<boolean> {
    this.ensureLoaded();
    const removed = await this.memory.remove(webId, endpoint);
    if (removed) await this.persist();
    return removed;
  }
}

export function generateVapidKeyPair(): VapidKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pubJwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const privJwk = privateKey.export({ format: 'jwk' }) as { d: string };
  const rawPub = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(pubJwk.x, 'base64url'),
    Buffer.from(pubJwk.y, 'base64url'),
  ]);
  const rawPriv = Buffer.from(privJwk.d, 'base64url');
  return {
    publicKey: rawPub.toString('base64url'),
    privateKey: rawPriv.toString('base64url'),
  };
}

/**
 * Load or auto-generate & persist a VAPID keypair with zero mandatory configuration.
 */
export function loadOrCreateVapidKeyPair(options?: {
  publicKey?: string;
  privateKey?: string;
  persistFilePath?: string;
}): VapidKeyPair {
  if (options?.publicKey?.trim() && options?.privateKey?.trim()) {
    return {
      publicKey: options.publicKey.trim(),
      privateKey: options.privateKey.trim(),
    };
  }
  if (options?.persistFilePath) {
    try {
      if (fs.existsSync(options.persistFilePath)) {
        const parsed = JSON.parse(fs.readFileSync(options.persistFilePath, 'utf8')) as Partial<VapidKeyPair>;
        if (parsed.publicKey && parsed.privateKey) {
          return { publicKey: parsed.publicKey, privateKey: parsed.privateKey };
        }
      }
    } catch {
      // Regenerate below if unreadable.
    }
    const generated = generateVapidKeyPair();
    try {
      fs.mkdirSync(path.dirname(options.persistFilePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(options.persistFilePath, JSON.stringify(generated, null, 2), { mode: 0o600 });
    } catch {
      // Fall back to in-memory generated keys if disk is read-only.
    }
    return generated;
  }
  return generateVapidKeyPair();
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost'
    || host === '::1'
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host.endsWith('.svc.cluster.local')
  ) {
    return true;
  }
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host) || /^0\./.test(host)) {
    return true;
  }
  const m172 = /^172\.(\d+)\./.exec(host);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) {
    return true;
  }
  if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')) {
    return true;
  }
  return false;
}

export function validateWebPushEndpoint(endpoint: string, allowInsecureForTest = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new Error('Invalid Web Push endpoint URL');
  }
  if (!allowInsecureForTest) {
    if (parsed.protocol !== 'https:') {
      throw new Error('Web Push endpoint must use https://');
    }
    if (isPrivateOrLocalHostname(parsed.hostname)) {
      throw new Error('Web Push endpoint must target a public push service');
    }
  } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Web Push endpoint must use http:// or https://');
  }
  return parsed;
}

export function validateWebPushKeys(keys: { p256dh?: unknown; auth?: unknown }): { p256dh: string; auth: string } {
  if (typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') {
    throw new Error('Web Push subscription keys.p256dh and keys.auth are required');
  }
  const p256dhBuf = Buffer.from(keys.p256dh, 'base64url');
  const authBuf = Buffer.from(keys.auth, 'base64url');
  if (p256dhBuf.length !== 65 || p256dhBuf[0] !== 0x04) {
    throw new Error('Invalid Web Push p256dh public key (expected 65-byte uncompressed P-256 key)');
  }
  if (authBuf.length !== 16) {
    throw new Error('Invalid Web Push auth secret (expected 16-byte secret)');
  }
  return { p256dh: keys.p256dh.trim(), auth: keys.auth.trim() };
}

/**
 * Create an RFC 8292 VAPID ES256 Authorization header (`vapid t=<jwt>, k=<pub>`).
 */
export function buildVapidAuthorizationHeader(input: {
  audience: string;
  subject: string;
  vapidKeys: VapidKeyPair;
  expirationSeconds?: number;
  nowSeconds?: number;
}): string {
  const pubRaw = Buffer.from(input.vapidKeys.publicKey, 'base64url');
  if (pubRaw.length !== 65 || pubRaw[0] !== 0x04) {
    throw new Error('Invalid VAPID public key');
  }
  const x = pubRaw.subarray(1, 33).toString('base64url');
  const y = pubRaw.subarray(33, 65).toString('base64url');
  const privateKeyObj = createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', x, y, d: input.vapidKeys.privateKey },
    format: 'jwk',
  });

  const now = input.nowSeconds ?? Math.floor(Date.now() / 1_000);
  const exp = now + Math.max(60, Math.min(43_200, input.expirationSeconds ?? 43_200));
  const headerB64 = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify({ aud: input.audience, exp, sub: input.subject })).toString('base64url');
  const unsigned = `${headerB64}.${payloadB64}`;

  const signer = createSign('SHA256');
  signer.update(unsigned);
  signer.end();
  const signature = signer.sign({ key: privateKeyObj, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `vapid t=${unsigned}.${signature}, k=${input.vapidKeys.publicKey}`;
}

/**
 * Encrypt a Web Push payload according to RFC 8291 (`aes128gcm` content coding).
 */
export function encryptWebPushPayload(input: {
  plaintext: Buffer | string;
  userPublicKeyBase64Url: string;
  userAuthBase64Url: string;
}): Buffer {
  const uaPublic = Buffer.from(input.userPublicKeyBase64Url, 'base64url');
  const authSecret = Buffer.from(input.userAuthBase64Url, 'base64url');
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error('Invalid subscriber p256dh public key');
  }
  if (authSecret.length !== 16) {
    throw new Error('Invalid subscriber auth secret');
  }

  const ecdh = createECDH('prime256v1');
  const asPublic = ecdh.generateKeys();
  const ecdhSecret = ecdh.computeSecret(uaPublic);
  const salt = randomBytes(16);

  // RFC 8291 §3.3: IKM = HKDF-SHA-256(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\0" || ua_public || as_public, L=32)
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32));

  // RFC 8188 §2.2/§2.3: CEK (16 bytes) and Nonce (12 bytes)
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12));

  const payloadBytes = typeof input.plaintext === 'string' ? Buffer.from(input.plaintext, 'utf8') : input.plaintext;
  // Single final record: plaintext || 0x02 delimiter
  const padded = Buffer.concat([payloadBytes, Buffer.from([0x02])]);

  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);

  // RFC 8188 §2.1 header: salt (16) || rs (4, uint32be=4096) || idlen (1, =65) || keyid (65, asPublic)
  const header = Buffer.alloc(16 + 4 + 1 + asPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublic.length, 20);
  asPublic.copy(header, 21);

  return Buffer.concat([header, encrypted]);
}

export type WebPushFetchFn = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface WebPushChannelOptions {
  vapidKeys: VapidKeyPair;
  subject: string;
  store?: WebPushSubscriptionStore;
  fetchImpl?: WebPushFetchFn;
  allowInsecureEndpointsForTest?: boolean;
}

export class WebPushChannel implements SystemNotificationChannel {
  public readonly id = 'webpush';
  public readonly vapidKeys: VapidKeyPair;
  public readonly store: WebPushSubscriptionStore;
  private readonly subject: string;
  private readonly fetchImpl: WebPushFetchFn;
  private readonly allowInsecureEndpointsForTest: boolean;

  public constructor(options: WebPushChannelOptions) {
    this.vapidKeys = options.vapidKeys;
    this.subject = options.subject;
    this.store = options.store ?? new MemoryWebPushSubscriptionStore();
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.allowInsecureEndpointsForTest = options.allowInsecureEndpointsForTest ?? false;
  }

  public isConfigured(): boolean {
    return Boolean(this.vapidKeys.publicKey && this.vapidKeys.privateKey);
  }

  public async send(recipientWebId: string, event: SystemNotificationEvent): Promise<ChannelDeliveryResult> {
    const subscriptions = await this.store.listByWebId(recipientWebId);
    if (subscriptions.length === 0) {
      return { channelId: this.id, attempted: 0, delivered: 0, failed: 0, skipped: true };
    }

    const payloadJson = JSON.stringify({
      kind: event.kind,
      title: event.title,
      body: event.body,
      url: event.url,
      runId: event.runId,
      taskId: event.taskId,
      approvalId: event.approvalId,
      priority: event.priority ?? 'normal',
      createdAt: event.createdAt,
    });

    let delivered = 0;
    let failed = 0;
    let lastError: string | undefined;

    for (const sub of subscriptions) {
      try {
        const endpointUrl = validateWebPushEndpoint(sub.endpoint, this.allowInsecureEndpointsForTest);
        const encryptedBody = encryptWebPushPayload({
          plaintext: payloadJson,
          userPublicKeyBase64Url: sub.keys.p256dh,
          userAuthBase64Url: sub.keys.auth,
        });
        const authorization = buildVapidAuthorizationHeader({
          audience: endpointUrl.origin,
          subject: this.subject,
          vapidKeys: this.vapidKeys,
        });
        const response = await this.fetchImpl(endpointUrl.toString(), {
          method: 'POST',
          headers: {
            Authorization: authorization,
            'Content-Encoding': 'aes128gcm',
            'Content-Type': 'application/octet-stream',
            TTL: '86400',
            Urgency: event.priority === 'high' ? 'high' : 'normal',
          },
          body: new Uint8Array(encryptedBody),
          signal: AbortSignal.timeout(10_000),
        });
        if (response.status >= 200 && response.status < 300) {
          delivered += 1;
        } else {
          failed += 1;
          lastError = `Push service HTTP ${response.status}`;
          // RFC 8030: 404 or 410 means the subscription is permanently gone.
          if (response.status === 404 || response.status === 410) {
            await this.store.remove(recipientWebId, sub.endpoint);
          }
        }
      } catch (error) {
        failed += 1;
        lastError = error instanceof Error ? error.message : String(error);
      }
    }

    return {
      channelId: this.id,
      attempted: subscriptions.length,
      delivered,
      failed,
      ...(lastError ? { error: lastError } : {}),
    };
  }
}
