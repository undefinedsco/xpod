/**
 * Approval records that ask the owner to sign an external agent in again.
 *
 * The owner either enters the shown `userCode` on the official login page and
 * approves without a reply, or answers with the one-time code that page shows.
 * That code is encrypted for the device's key of that one request, so the Pod only
 * ever stores ciphertext whose private key is dropped with the request.
 */
const ACTION_PREFIX = 'urn:xpod:acp:sign-in:';
const REPLY_VERSION = 'v1';
const REPLY_LIMIT = 8_192;
const KEY_INFO = new TextEncoder().encode('xpod-acp-sign-in-v1');
const CURVE = { name: 'ECDH', namedCurve: 'P-256' } as const;

export interface AgentSignInRequest {
  type: 'agent-sign-in';
  url: string;
  /** Present when the owner enters this code on the login page and nothing is sent back. */
  userCode?: string;
  /** Raw P-256 public key of this request, base64url. */
  publicKey: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  message: string;
  /** The previous code was refused. */
  retry?: true;
}

export function agentSignInAction(executor: string): string {
  return `${ACTION_PREFIX}${executor}`;
}

export function isAgentSignInAction(action: unknown): boolean {
  return typeof action === 'string' && action.startsWith(ACTION_PREFIX);
}

export interface AgentSignInKey {
  readonly publicKey: string;
  /** Undefined for anything not encrypted for exactly this key. */
  decrypt(reply: string | undefined): Promise<string | undefined>;
}

export async function createAgentSignInKey(): Promise<AgentSignInKey> {
  const pair = await crypto.subtle.generateKey(CURVE, false, [ 'deriveBits' ]);
  const publicKey = await crypto.subtle.exportKey('raw', pair.publicKey);
  return {
    publicKey: Buffer.from(publicKey).toString('base64url'),
    async decrypt(reply) {
      const [ version, sender, iv, ciphertext, ...rest ] = reply && reply.length <= REPLY_LIMIT ? reply.split('.') : [];
      if (version !== REPLY_VERSION || !sender || !iv || !ciphertext || rest.length > 0) return undefined;
      try {
        const senderBytes = Buffer.from(sender, 'base64url');
        const senderKey = await crypto.subtle.importKey('raw', senderBytes, CURVE, false, []);
        const key = await replyKey(pair.privateKey, senderKey, 'decrypt');
        const code = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: Buffer.from(iv, 'base64url'), additionalData: publicKey }, key, Buffer.from(ciphertext, 'base64url'));
        return new TextDecoder('utf-8', { fatal: true }).decode(code);
      } catch {
        return undefined;
      }
    },
  };
}

/** The owner's side of the exchange; LinX implements the same format. */
export async function encryptAgentSignInCode(code: string, devicePublicKey: string): Promise<string> {
  const deviceBytes = Buffer.from(devicePublicKey, 'base64url');
  const deviceKey = await crypto.subtle.importKey('raw', deviceBytes, CURVE, false, []);
  const pair = await crypto.subtle.generateKey(CURVE, false, [ 'deriveBits' ]);
  const key = await replyKey(pair.privateKey, deviceKey, 'encrypt');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: deviceBytes }, key, new TextEncoder().encode(code));
  const sender = await crypto.subtle.exportKey('raw', pair.publicKey);
  return [ REPLY_VERSION, ...[ sender, iv, ciphertext ].map(part => Buffer.from(part as ArrayBuffer).toString('base64url')) ].join('.');
}

async function replyKey(privateKey: CryptoKey, publicKey: CryptoKey, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
  const secret = await crypto.subtle.deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256);
  const material = await crypto.subtle.importKey('raw', secret, 'HKDF', false, [ 'deriveKey' ]);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: KEY_INFO },
    material, { name: 'AES-GCM', length: 256 }, false, [ usage ]);
}

/** Push and email text. A sign-in request carries its login link, so these only say that one is waiting. */
export function approvalNotificationText(
  approval: { action: string; target: string; description?: string | null },
): { title: string; body: string } {
  if (isAgentSignInAction(approval.action)) {
    return { title: '需要重新登录', body: '请在 LinX 中完成登录，任务会接着执行。' };
  }
  return { title: `需要审批：${approval.action}`, body: approval.description || `操作目标：${approval.target}` };
}
