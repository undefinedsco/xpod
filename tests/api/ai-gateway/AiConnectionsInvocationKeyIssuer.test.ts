import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AiConnectionsInvocationKeyIssuer } from '../../../src/api/ai-gateway/auth/AiConnectionsInvocationKeyIssuer';
import { AesInvocationTokenCodec } from '../../../src/api/ai-gateway/auth/InvocationTokenCodec';
import { localExecutionProofInput } from '../../../src/api/ai-gateway/auth/LocalExecutionProof';
import { canManageGatewayKeys } from '../../../src/api/ai-gateway/auth/GatewayPrincipal';

const WEB_ID = 'https://pod.example/alice/profile/card#me';
const SCOPES = ['models:read', 'inference:write'];
const AI_CONNECTIONS_INVOCATION_SCOPES = SCOPES;
const AUDIENCE = 'https://pod.example';

describe('AiConnectionsInvocationKeyIssuer', () => {
  it('single-flights concurrent issuance and reuses within the safety window', async () => {
    let now = new Date('2026-07-24T00:00:00.000Z');
    const codec = new AesInvocationTokenCodec({
      active: { kid: 'active', secret: 'invocation-secret' },
    });
    const issuer = new AiConnectionsInvocationKeyIssuer({
      codec,
      deployment: 'local',
      baseUrl: 'http://127.0.0.1:3000/v1',
      audience: 'http://127.0.0.1:3000',
      now: () => now,
    });
    const context = { auth: { type: 'solid' as const, webId: WEB_ID } };

    const concurrent = await Promise.all(Array.from({ length: 20 }, () => issuer.issue(context)));
    expect(new Set(concurrent.map((entry) => entry.apiKey)).size).toBe(1);
    expect(new Set(concurrent.map((entry) => entry.expiresAt)).size).toBe(1);
    now = new Date('2026-07-24T00:04:20.000Z');
    expect((await issuer.issue(context)).apiKey).toBe(concurrent[0].apiKey);
  });

  it('binds signed Pod scope and isolates the cache between Pods of the same owner', async () => {
    const codec = new AesInvocationTokenCodec({ active: { kid: 'active', secret: 'pod-bound-invocation-secret' } });
    const issuer = new AiConnectionsInvocationKeyIssuer({ codec, deployment: 'local', baseUrl: 'https://gateway.example/v1' });
    const podA = 'https://storage.example/alice-a/';
    const podB = 'https://storage.example/alice-b/';
    const context = (authorizedPodUrl: string) => ({ auth: { type: 'solid' as const, webId: WEB_ID, authorizedPodUrl } });
    const first = await issuer.issue(context(podA));
    expect(codec.decode(first.apiKey)?.podUrl).toBe(podA);
    expect((await issuer.issue(context(podA))).apiKey).toBe(first.apiKey);
    const other = await issuer.issue(context(podB));
    expect(other.apiKey).not.toBe(first.apiKey);
    expect(codec.decode(other.apiKey)?.podUrl).toBe(podB);
    // The signed fact never comes from the untrusted hint alone.
    const unbound = await issuer.issue({ auth: { type: 'solid', webId: WEB_ID, requestedPodUrl: podA } });
    expect(codec.decode(unbound.apiKey)?.podUrl).toBeUndefined();
  });

  it('rotates before expiry and decodes as the current WebID with minimal scopes', async () => {
    let now = new Date('2026-07-24T00:00:00.000Z');
    const codec = new AesInvocationTokenCodec({
      active: { kid: 'active', secret: 'invocation-secret' },
    });
    const issuer = new AiConnectionsInvocationKeyIssuer({
      codec,
      deployment: 'local',
      baseUrl: 'http://127.0.0.1:3000/v1',
      audience: 'http://127.0.0.1:3000',
      ttlMs: 5 * 60_000,
      reuseSafetyMarginMs: 30_000,
      now: () => now,
    });
    const context = { auth: { type: 'solid' as const, webId: WEB_ID } };
    const first = await issuer.issue(context);

    now = new Date('2026-07-24T00:04:31.000Z');
    const rotated = await issuer.issue(context);
    expect(rotated.apiKey).not.toBe(first.apiKey);
    expect(rotated.expiresAt).toBe('2026-07-24T00:09:31.000Z');

    const claims = codec.decode(rotated.apiKey);
    expect(claims).toMatchObject({
      webId: WEB_ID,
      audience: 'http://127.0.0.1:3000',
      scopes: AI_CONNECTIONS_INVOCATION_SCOPES,
    });
    // Invocation principals never manage persistent credentials.
    expect(canManageGatewayKeys({
      type: 'solid',
      webId: WEB_ID,
      accountId: WEB_ID,
      internalInvocation: true,
      scopes: claims?.scopes ?? [],
      tokenType: 'Bearer',
    } as any)).toBe(false);
  });

  it('fails closed for untrusted, chained, and non-canonical Solid identities', async () => {
    const codec = new AesInvocationTokenCodec({
      active: { kid: 'active', secret: 'invocation-secret' },
    });
    const issuer = new AiConnectionsInvocationKeyIssuer({
      codec,
      deployment: 'cloud',
      baseUrl: 'https://api.example/v1',
      audience: 'https://api.example',
    });

    await expect(issuer.issue({ userId: 'anonymous' })).rejects.toThrow(/authenticated Solid WebID/);
    await expect(issuer.issue({
      auth: { type: 'solid', webId: WEB_ID, viaGatewayApiKey: true },
    })).rejects.toThrow(/authenticated Solid WebID/);
    await expect(issuer.issue({
      auth: { type: 'solid', webId: 'HTTPS://pod.example:443/alice/../alice/profile/card#me' },
    })).rejects.toThrow(/canonical/);
  });

  it('carries the owner active Gateway model into the invocation config', async () => {
    const codec = new AesInvocationTokenCodec({ active: { kid: 'active', secret: 'invocation-secret' } });
    const issuer = new AiConnectionsInvocationKeyIssuer({
      codec,
      deployment: 'local',
      baseUrl: 'http://127.0.0.1:3000/v1',
      audience: 'http://127.0.0.1:3000',
      resolveModel: async ({ webId }) => webId === WEB_ID ? 'deepseek-v4-pro' : undefined,
    });
    const issued = await issuer.issue({ auth: { type: 'solid', webId: WEB_ID } });
    expect(issued.model).toBe('deepseek-v4-pro');
  });

  it('still issues the key without a model when model lookup fails', async () => {
    const codec = new AesInvocationTokenCodec({ active: { kid: 'active', secret: 'invocation-secret' } });
    const issuer = new AiConnectionsInvocationKeyIssuer({
      codec,
      deployment: 'local',
      baseUrl: 'http://127.0.0.1:3000/v1',
      audience: 'http://127.0.0.1:3000',
      resolveModel: async () => { throw new Error('catalog unavailable'); },
    });
    const issued = await issuer.issue({ auth: { type: 'solid', webId: WEB_ID } });
    expect(issued.apiKey).toMatch(/^xpod_inv_v1\./);
    expect(issued.model).toBeUndefined();
  });

  it('issues a short-lived scoped xpod_inv_v1 token (never sk-) for viaApiKey contexts carrying taskCredential', async () => {
    const now = new Date('2026-07-24T00:00:00.000Z');
    const codec = new AesInvocationTokenCodec({ active: { kid: 'active', secret: 'invocation-secret' } });
    const issuer = new AiConnectionsInvocationKeyIssuer({
      codec,
      deployment: 'local',
      baseUrl: 'http://127.0.0.1:3000/v1',
      audience: 'http://127.0.0.1:3000',
      now: () => now,
      resolveModel: async () => 'openai/gpt-5',
    });

    const issued = await issuer.issue({
      auth: {
        type: 'solid',
        webId: WEB_ID,
        viaApiKey: true,
        clientId: 'task-client-id',
        clientSecret: 'super-secret-never-leak',
        taskCredential: { credentialRef: 'taskcred_bg_1', version: 3 },
      },
      taskCredential: { credentialRef: 'taskcred_bg_1', version: 3 },
    });

    expect(issued.apiKey).toMatch(/^xpod_inv_v1\./);
    expect(issued.apiKey.startsWith('sk-')).toBe(false);
    expect(issued.apiKey).not.toContain('super-secret-never-leak');
    expect(issued.apiKey).not.toContain('task-client-id');
    expect(issued.expiresAt).toBe('2026-07-24T00:10:00.000Z');
    expect(issued.model).toBe('openai/gpt-5');

    const claims = codec.decode(issued.apiKey);
    expect(claims).toMatchObject({
      webId: WEB_ID,
      scopes: ['models:read', 'inference:write'],
      taskCredential: { credentialRef: 'taskcred_bg_1', version: 3 },
    });
  });

  it('also issues xpod_inv_v1 when taskCredential is carried on top-level context and isolates cache by credentialRef and version', async () => {
    const now = new Date('2026-07-24T00:00:00.000Z');
    const codec = new AesInvocationTokenCodec({ active: { kid: 'active', secret: 'invocation-secret' } });
    const issuer = new AiConnectionsInvocationKeyIssuer({
      codec,
      deployment: 'local',
      baseUrl: 'http://127.0.0.1:3000/v1',
      audience: 'http://127.0.0.1:3000',
      now: () => now,
    });

    const baseAuth = {
      type: 'solid' as const,
      webId: WEB_ID,
      viaApiKey: true,
      clientId: 'task-client-id',
      clientSecret: 'task-client-secret',
    };

    const v1 = await issuer.issue({
      auth: { ...baseAuth, taskCredential: { credentialRef: 'taskcred_rot', version: 1 } },
    });
    const v1Again = await issuer.issue({
      auth: baseAuth,
      taskCredential: { credentialRef: 'taskcred_rot', version: 1 },
    });
    const v2 = await issuer.issue({
      auth: { ...baseAuth, taskCredential: { credentialRef: 'taskcred_rot', version: 2 } },
    });
    const otherRef = await issuer.issue({
      auth: { ...baseAuth, taskCredential: { credentialRef: 'taskcred_other', version: 1 } },
    });

    expect(v1.apiKey).toMatch(/^xpod_inv_v1\./);
    expect(v1Again.apiKey).toBe(v1.apiKey);
    expect(v2.apiKey).toMatch(/^xpod_inv_v1\./);
    expect(v2.apiKey).not.toBe(v1.apiKey);
    expect(otherRef.apiKey).not.toBe(v1.apiKey);
    expect(codec.decode(v1.apiKey)?.taskCredential).toEqual({ credentialRef: 'taskcred_rot', version: 1 });
    expect(codec.decode(v2.apiKey)?.taskCredential).toEqual({ credentialRef: 'taskcred_rot', version: 2 });
    expect(codec.decode(otherRef.apiKey)?.taskCredential).toEqual({ credentialRef: 'taskcred_other', version: 1 });

    await expect(issuer.issue({
      auth: { ...baseAuth, taskCredential: { credentialRef: 'taskcred_rot', version: 1 } },
      taskCredential: { credentialRef: 'taskcred_rot', version: 2 },
    })).rejects.toThrow(/taskCredential mismatch/);

    await expect(issuer.issueClientConfiguration({
      auth: { type: 'solid', webId: WEB_ID, taskCredential: { credentialRef: 'taskcred_rot', version: 1 } },
    })).rejects.toThrow(/interactive Solid WebID/);
  });

  it('preserves backward-compatible sk- issuance for non-taskCredential interactive viaApiKey callers', async () => {
    const codec = new AesInvocationTokenCodec({ active: { kid: 'active', secret: 'invocation-secret' } });
    const issuer = new AiConnectionsInvocationKeyIssuer({
      codec,
      deployment: 'local',
      baseUrl: 'http://127.0.0.1:3000/v1',
      audience: 'http://127.0.0.1:3000',
    });

    const issued = await issuer.issue({
      auth: {
        type: 'solid',
        webId: WEB_ID,
        viaApiKey: true,
        clientId: 'interactive-client',
        clientSecret: 'interactive-secret',
      },
    });

    expect(issued.apiKey).toBe(`sk-${Buffer.from('interactive-client:interactive-secret', 'utf8').toString('base64')}`);
  });

  it('issues unified signed actor claims for both Worker and SuperAgent, isolates cache by runId, and keeps Worker scopes narrow', async () => {
    const now = new Date('2026-07-24T00:00:00.000Z');
    const codec = new AesInvocationTokenCodec({ active: { kid: 'active', secret: 'invocation-secret' } });
    const issuer = new AiConnectionsInvocationKeyIssuer({
      codec,
      deployment: 'local',
      baseUrl: 'http://127.0.0.1:3000/v1',
      audience: 'http://127.0.0.1:3000',
      now: () => now,
    });

    const baseCtx = {
      auth: {
        type: 'solid' as const,
        webId: WEB_ID,
        viaApiKey: true,
        clientId: 'task-client',
        clientSecret: 'never-leak',
        taskCredential: { credentialRef: 'taskcred_sa_1', version: 2 },
      },
      taskCredential: { credentialRef: 'taskcred_sa_1', version: 2 },
    };

    const workerNoActor = await issuer.issue(baseCtx);
    const workerWithActor = await issuer.issue({
      ...baseCtx,
      actor: {
        agentRole: 'worker',
        agentId: 'worker-coder',
        runId: 'run-w-1',
        threadId: 'thread-w-1',
        taskId: 'task-w-1',
      },
    });
    const saRun1 = await issuer.issue({
      ...baseCtx,
      actor: {
        agentRole: 'superagent',
        agentId: 'superagent',
        runId: 'run-1',
        threadId: 'thread-1',
        taskId: 'task-1',
      },
    });
    const saRun2 = await issuer.issue({
      ...baseCtx,
      actor: {
        agentRole: 'superagent',
        agentId: 'superagent',
        runId: 'run-2',
        threadId: 'thread-1',
        taskId: 'task-1',
      },
    });

    expect(workerNoActor.apiKey).toMatch(/^xpod_inv_v1\./);
    expect(workerWithActor.apiKey).toMatch(/^xpod_inv_v1\./);
    expect(saRun1.apiKey).toMatch(/^xpod_inv_v1\./);
    expect(saRun2.apiKey).toMatch(/^xpod_inv_v1\./);
    expect(workerWithActor.apiKey).not.toBe(workerNoActor.apiKey);
    expect(saRun1.apiKey).not.toBe(workerWithActor.apiKey);
    expect(saRun2.apiKey).not.toBe(saRun1.apiKey);

    expect(codec.decode(workerNoActor.apiKey)).toMatchObject({
      scopes: ['models:read', 'inference:write'],
    });
    expect(codec.decode(workerNoActor.apiKey)?.actor).toBeUndefined();

    expect(codec.decode(workerWithActor.apiKey)).toMatchObject({
      scopes: ['models:read', 'inference:write'],
      actor: {
        agentRole: 'worker',
        agentId: 'worker-coder',
        runId: 'run-w-1',
        threadId: 'thread-w-1',
        taskId: 'task-w-1',
      },
    });

    expect(codec.decode(saRun1.apiKey)).toMatchObject({
      scopes: ['models:read', 'inference:write', 'sparql:read', 'orchestrate:tasks'],
      actor: {
        agentRole: 'superagent',
        agentId: 'superagent',
        runId: 'run-1',
        threadId: 'thread-1',
        taskId: 'task-1',
      },
    });
    expect(codec.decode(saRun2.apiKey)?.actor?.runId).toBe('run-2');

    // Rejects unknown agentRole or smuggled fields (like causalChain / clientSecret)
    await expect(issuer.issue({
      ...baseCtx,
      actor: {
        agentRole: 'admin',
        agentId: 'admin-1',
        runId: 'run-3',
        threadId: 'thread-1',
      },
    })).rejects.toThrow(/actor/);

    await expect(issuer.issue({
      ...baseCtx,
      actor: {
        agentRole: 'superagent',
        agentId: 'superagent',
        runId: 'run-3',
        threadId: 'thread-1',
        causalChain: { hopCount: 0 },
      },
    })).rejects.toThrow(/actor/);
  });

  it('issueForLocalExecution emits sk- client credentials + localExecutionProof even when taskCredential is present (while issue() stays scoped xpod_inv_v1)', async () => {
    const now = new Date('2026-07-24T00:00:00.000Z');
    const codec = new AesInvocationTokenCodec({
      active: { kid: 'active', secret: 'local-exec-secret' },
    });
    const issuer = new AiConnectionsInvocationKeyIssuer({
      codec,
      deployment: 'local',
      baseUrl: 'http://127.0.0.1:3000/v1',
      audience: 'http://127.0.0.1:3000',
      now: () => now,
      resolveModel: async () => 'kimi-k3',
    });

    // Exact shape returned by createLocalDevicePodContext(): carries BOTH viaApiKey/clientId/clientSecret AND taskCredential.
    const grant = { credentialRef: 'taskcred_local_device_1', version: 3 };
    const podUrl = 'https://storage.example/alice/';
    const sessionId = 'pi-session-42';
    const localDeviceContext = {
      userId: WEB_ID,
      auth: {
        type: 'solid' as const,
        webId: WEB_ID,
        authorizedPodUrl: podUrl,
        viaApiKey: true,
        clientId: 'local-device-client',
        clientSecret: 'local-device-secret',
      },
      taskCredential: grant,
    };

    const localInvocation = await issuer.issueForLocalExecution(localDeviceContext, grant, sessionId);
    expect(localInvocation.baseUrl).toBe('http://127.0.0.1:3000/v1');
    expect(localInvocation.model).toBe('kimi-k3');
    expect(localInvocation.apiKey).toBe(
      `sk-${Buffer.from('local-device-client:local-device-secret', 'utf8').toString('base64')}`,
    );
    expect(localInvocation.apiKey.startsWith('sk-')).toBe(true);
    expect(localInvocation.localExecutionProof).toMatch(/^xpod_inv_v1\./);

    const proofInput = localExecutionProofInput({
      type: 'solid',
      webId: WEB_ID,
      viaApiKey: true,
      clientId: 'local-device-client',
      clientSecret: 'local-device-secret',
      requestedPodUrl: podUrl,
      localExecutionProof: localInvocation.localExecutionProof,
      localExecutionSession: sessionId,
    }, WEB_ID);
    expect(proofInput).toBeDefined();
    expect(issuer.verifiesLocalExecution({
      ...grant,
      webId: proofInput!.webId,
      podUrl: proofInput!.podUrl,
      sessionId: proofInput!.sessionId,
      proof: proofInput!.proof,
    })).toBe(true);

    // Regular issue() on the same context MUST stay scoped xpod_inv_v1.* and never emit sk-.
    const regularInvocation = await issuer.issue(localDeviceContext);
    expect(regularInvocation.apiKey).toMatch(/^xpod_inv_v1\./);
    expect(regularInvocation.apiKey.startsWith('sk-')).toBe(false);
  });
});

describe('AesInvocationTokenCodec', () => {
  it('rejects tampered or cross-secret tokens and enforces the maximum TTL at encode time', async () => {
    const now = new Date('2026-07-24T00:00:00.000Z');
    const codec = new AesInvocationTokenCodec({
      active: { kid: 'active', secret: 'shared-secret' },
    });
    const otherCodec = new AesInvocationTokenCodec({
      active: { kid: 'active', secret: 'other-secret' },
    });
    const valid = codec.encode({
      deployment: 'local',
      audience: AUDIENCE,
      issuer: AUDIENCE,
      webId: WEB_ID,
      scopes: SCOPES,
      issuedAt: now,
      expiresAt: new Date(now.getTime() + 5 * 60_000),
    });

    expect(codec.decode(valid)?.webId).toBe(WEB_ID);
    expect(codec.decode(tamperInvocationTokenTag(valid))).toBeUndefined();
    expect(otherCodec.decode(valid)).toBeUndefined();
    expect(() => codec.encode({
      deployment: 'local',
      audience: AUDIENCE,
      issuer: AUDIENCE,
      webId: WEB_ID,
      scopes: SCOPES,
      issuedAt: now,
      expiresAt: new Date(now.getTime() + 15 * 60_000 + 1),
    })).toThrow(/TTL/);
  });

  it('accepts tokens encrypted by a previous key but issues only with the active key', async () => {
    const oldCodec = new AesInvocationTokenCodec({
      active: { kid: 'old', secret: 'old-secret' },
    });
    const rotatingCodec = new AesInvocationTokenCodec({
      active: { kid: 'new', secret: 'new-secret' },
      previous: [{ kid: 'old', secret: 'old-secret' }],
    });
    const now = new Date('2026-07-24T00:00:00.000Z');
    const oldToken = oldCodec.encode({
      deployment: 'cloud',
      audience: AUDIENCE,
      issuer: AUDIENCE,
      webId: WEB_ID,
      scopes: SCOPES,
      issuedAt: now,
      expiresAt: new Date(now.getTime() + 60_000),
    });
    const newToken = rotatingCodec.encode({
      deployment: 'cloud',
      audience: AUDIENCE,
      issuer: AUDIENCE,
      webId: WEB_ID,
      scopes: SCOPES,
      issuedAt: now,
      expiresAt: new Date(now.getTime() + 60_000),
    });

    expect(oldToken).toMatch(/^xpod_inv_v1\.old\./);
    expect(newToken).toMatch(/^xpod_inv_v1\.new\./);
    expect(rotatingCodec.decode(oldToken)?.webId).toBe(WEB_ID);
    expect(oldCodec.decode(newToken)).toBeUndefined();
  });

  it('round-trips taskCredential bindings and stays backward-compatible with legacy tokens', () => {
    const now = new Date('2026-07-24T00:00:00.000Z');
    const codec = new AesInvocationTokenCodec({
      active: { kid: 'active', secret: 'shared-secret' },
    });

    const legacyToken = codec.encode({
      deployment: 'cloud',
      audience: AUDIENCE,
      issuer: AUDIENCE,
      webId: WEB_ID,
      scopes: SCOPES,
      issuedAt: now,
      expiresAt: new Date(now.getTime() + 60_000),
    });
    const boundToken = codec.encode({
      deployment: 'cloud',
      audience: AUDIENCE,
      issuer: AUDIENCE,
      webId: WEB_ID,
      scopes: SCOPES,
      issuedAt: now,
      expiresAt: new Date(now.getTime() + 60_000),
      taskCredential: { credentialRef: 'taskcred_abc_1', version: 4 },
    });
    const ownerGrantToken = codec.encode({
      deployment: 'local',
      audience: AUDIENCE,
      issuer: AUDIENCE,
      webId: WEB_ID,
      scopes: SCOPES,
      issuedAt: now,
      expiresAt: new Date(now.getTime() + 60_000),
      taskCredential: { ownerGrant: true },
    });

    expect(codec.decode(legacyToken)?.taskCredential).toBeUndefined();
    expect(codec.decode(boundToken)?.taskCredential).toEqual({ credentialRef: 'taskcred_abc_1', version: 4 });
    expect(codec.decode(ownerGrantToken)?.taskCredential).toEqual({ ownerGrant: true });
    expect(codec.decode(tamperInvocationTokenTag(boundToken))).toBeUndefined();

    for (const invalid of [
      {},
      { version: 1 },
      { credentialRef: '' },
      { credentialRef: 'taskcred_1', version: 0 },
      { credentialRef: 'taskcred_1', ownerGrant: true },
      { credentialRef: 'taskcred_1', clientSecret: 'must-reject' },
      { ownerGrant: false },
    ]) {
      expect(() => codec.encode({
        deployment: 'local',
        audience: AUDIENCE,
        issuer: AUDIENCE,
        webId: WEB_ID,
        scopes: SCOPES,
        issuedAt: now,
        expiresAt: new Date(now.getTime() + 60_000),
        taskCredential: invalid as any,
      })).toThrow(/taskCredential/);
    }

    // Even a validly encrypted payload with smuggled fields inside taskCredential is rejected on decode.
    const crafted = encryptRawInvocationPayload('active', 'shared-secret', {
      v: 1,
      kid: 'active',
      deployment: 'local',
      aud: AUDIENCE,
      iss: AUDIENCE,
      webId: WEB_ID,
      scopes: SCOPES,
      iat: now.getTime(),
      exp: now.getTime() + 60_000,
      jti: 'crafted_jti_1234567890',
      taskCredential: { credentialRef: 'taskcred_1', clientSecret: 'leaked' },
    });
    expect(codec.decode(crafted)).toBeUndefined();
  });
});

function encryptRawInvocationPayload(kid: string, secret: string, payload: Record<string, unknown>): string {
  const key = createHash('sha256')
    .update('xpod:gateway:internal-invocation:v1\0', 'utf8')
    .update(secret, 'utf8')
    .digest()
    .subarray(0, 32);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(`xpod:gateway:internal-invocation:v1.${kid}`));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['xpod_inv_v1', kid, nonce.toString('base64url'), ciphertext.toString('base64url'), tag.toString('base64url')].join('.');
}

function tamperInvocationTokenTag(token: string): string {
  const parts = token.split('.');
  const tag = parts.at(-1);
  if (!tag) throw new Error('Expected an invocation token authentication tag');
  parts[parts.length - 1] = `${tag.startsWith('A') ? 'B' : 'A'}${tag.slice(1)}`;
  return parts.join('.');
}
