import { IncomingMessage } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import {
  createGatewayApiKey,
  type GatewayDeployment,
} from '../../../src/api/ai-gateway/auth/GatewayApiKey';
import {
  GatewayApiKeyAuthenticator,
  type GatewayAccessKeyRecord,
  type GatewayAccessKeyRepository,
} from '../../../src/api/ai-gateway/auth/GatewayApiKeyAuthenticator';
import { AesInvocationTokenCodec } from '../../../src/api/ai-gateway/auth/InvocationTokenCodec';
import { canManageGatewayKeys } from '../../../src/api/ai-gateway/auth/GatewayPrincipal';

describe('GatewayApiKeyAuthenticator', () => {
  it('authenticates active Gateway API keys and touches usage', async () => {
    const issued = await createGatewayApiKey({
      deployment: 'local',
      keyId: 'gak_test',
      secret: 'secret',
    });
    const record: GatewayAccessKeyRecord = {
      id: issued.record.id,
      owner: 'https://pod.example/alice/profile/card#me',
      secretHash: issued.record.secretHash,
      deployment: 'local',
      scopes: ['models:read', 'inference:write'],
      createdAt: new Date('2026-08-25T00:00:00.000Z'),
    };
    const repository = memoryGatewayRepository(record);
    const authenticator = new GatewayApiKeyAuthenticator({
      repository,
      deployment: 'local',
      now: () => new Date('2026-08-25T01:00:00.000Z'),
    });

    const result = await authenticator.authenticate(bearerRequest(issued.plaintext));

    expect(result.success).toBe(true);
    if (!result.context || result.context.type !== 'solid') {
      throw new Error('Expected Gateway API key authentication to return a Solid auth context.');
    }
    expect(result.context.webId).toBe(record.owner);
    expect(result.context).toMatchObject({
      viaGatewayApiKey: true,
      gatewayRuntimeAccess: true,
      gatewayKeyId: record.id,
      scopes: ['models:read', 'inference:write'],
    });
    expect(canManageGatewayKeys(result.context)).toBe(false);
    expect(repository.touchLastUsed).toHaveBeenCalledWith(
      record.id,
      new Date('2026-08-25T01:00:00.000Z'),
      expect.objectContaining({ gatewayKeyVerification: { reason: 'gateway-key-verifier' } }),
    );
  });

  it('rejects disabled keys', async () => {
    const issued = await createGatewayApiKey({
      deployment: 'local',
      keyId: 'gak_disabled',
      secret: 'secret',
    });
    const authenticator = new GatewayApiKeyAuthenticator({
      repository: memoryGatewayRepository({
        id: issued.record.id,
        owner: 'https://pod.example/alice/profile/card#me',
        secretHash: issued.record.secretHash,
        deployment: 'local',
        scopes: ['models:read', 'inference:write'],
        createdAt: new Date('2026-08-25T00:00:00.000Z'),
        disabledAt: new Date('2026-08-25T00:10:00.000Z'),
      }),
      deployment: 'local',
    });

    const result = await authenticator.authenticate(bearerRequest(issued.plaintext));

    expect(result).toMatchObject({
      success: false,
      statusCode: 401,
      category: 'invalid_credentials',
    });
    expect(result).not.toHaveProperty('context');
  });

  it.each([
    ['expired', 'gak_expired', { expiresAt: new Date('2026-08-24T23:59:59.000Z') }],
    ['wrong scope', 'gak_wrong_scope', { scopes: ['models:read'] }],
    ['revoked', 'gak_revoked', { revokedAt: new Date('2026-08-25T00:10:00.000Z') }],
    ['wrong deployment', 'gak_wrong_deployment', { deployment: 'cloud' as const }],
  ])('does not grant gateway runtime access to %s keys', async (_label, keyId, patch) => {
    const issued = await createGatewayApiKey({
      deployment: 'local',
      keyId,
      secret: 'secret',
    });
    const authenticator = new GatewayApiKeyAuthenticator({
      repository: memoryGatewayRepository({
        id: issued.record.id,
        owner: 'https://pod.example/alice/profile/card#me',
        secretHash: issued.record.secretHash,
        deployment: 'local',
        scopes: ['models:read', 'inference:write'],
        createdAt: new Date('2026-08-25T00:00:00.000Z'),
        ...patch,
      }),
      deployment: 'local',
      now: () => new Date('2026-08-25T01:00:00.000Z'),
    });

    const result = await authenticator.authenticate(bearerRequest(issued.plaintext));

    expect(result).toMatchObject({
      success: false,
      statusCode: 401,
      category: 'invalid_credentials',
    });
    expect(result).not.toHaveProperty('context');
  });

  it.each(['wrong secret', 'missing key'] as const)(
    'does not grant runtime access or update usage for a %s',
    async (failure) => {
      const issued = await createGatewayApiKey({
        deployment: 'local',
        keyId: 'gak_invalid',
        secret: 'secret',
      });
      const repository = memoryGatewayRepository({
        id: failure === 'missing key' ? 'gak_other' : issued.record.id,
        owner: 'https://pod.example/alice/profile/card#me',
        secretHash: issued.record.secretHash,
        deployment: 'local',
        scopes: ['models:read', 'inference:write'],
        createdAt: new Date('2026-08-25T00:00:00.000Z'),
      });
      const authenticator = new GatewayApiKeyAuthenticator({ repository, deployment: 'local' });
      const bearer = failure === 'wrong secret' ? `${issued.plaintext}tampered` : issued.plaintext;

      const result = await authenticator.authenticate(bearerRequest(bearer));

      expect(result).toMatchObject({ success: false, statusCode: 401, category: 'invalid_credentials' });
      expect(result).not.toHaveProperty('context');
      expect(repository.touchLastUsed).not.toHaveBeenCalled();
    },
  );

  it('authenticates taskCredential xpod_inv_v1 tokens only on allowlisted inference routes and methods', async () => {
    const owner = 'https://pod.example/alice/profile/card#me';
    const codec = new AesInvocationTokenCodec({
      active: { kid: 'active', secret: 'gateway-invocation-secret' },
    });
    const issuedAt = new Date('2026-08-25T00:00:00.000Z');
    const expiresAt = new Date('2026-08-25T00:10:00.000Z');
    const boundToken = codec.encode({
      deployment: 'local',
      audience: 'http://127.0.0.1:3000',
      issuer: 'http://127.0.0.1:3000',
      webId: owner,
      scopes: ['models:read', 'inference:write'],
      issuedAt,
      expiresAt,
      taskCredential: { credentialRef: 'taskcred_bg_9', version: 5 },
    });
    const overScopedBoundToken = codec.encode({
      deployment: 'local',
      audience: 'http://127.0.0.1:3000',
      issuer: 'http://127.0.0.1:3000',
      webId: owner,
      scopes: ['models:read', 'inference:write', 'acceptance:read'],
      issuedAt,
      expiresAt,
      taskCredential: { credentialRef: 'taskcred_bg_9', version: 5 },
    });
    const legacyToken = codec.encode({
      deployment: 'local',
      audience: 'http://127.0.0.1:3000',
      issuer: 'http://127.0.0.1:3000',
      webId: owner,
      scopes: ['models:read', 'inference:write'],
      issuedAt,
      expiresAt,
    });
    const authenticator = new GatewayApiKeyAuthenticator({
      deployment: 'local',
      invocationTokenCodec: codec,
      invocationTokenAudience: 'http://127.0.0.1:3000',
      now: () => new Date('2026-08-25T00:02:00.000Z'),
    });

    for (const [method, url] of [
      ['GET', '/v1/models'],
      ['GET', '/v1/models?limit=10'],
      ['POST', '/v1/chat/completions'],
      ['POST', '/v1/responses'],
      ['POST', '/v1/messages'],
    ] as const) {
      const req = bearerRequest(boundToken, { method, url });
      expect(authenticator.canAuthenticate(req)).toBe(true);
      const boundResult = await authenticator.authenticate(req);
      expect(boundResult).toMatchObject({
        success: true,
        context: {
          type: 'solid',
          webId: owner,
          accountId: owner,
          viaGatewayApiKey: true,
          internalInvocation: true,
          scopes: ['models:read', 'inference:write'],
          taskCredential: { credentialRef: 'taskcred_bg_9', version: 5 },
        },
      });
      if (!boundResult.success || !boundResult.context) {
        throw new Error(`Expected invocation token authentication to succeed for ${method} ${url}`);
      }
      expect(canManageGatewayKeys(boundResult.context)).toBe(false);
    }

    for (const [label, opts] of [
      ['POST /v1/chatkit', { method: 'POST', url: '/v1/chatkit' }],
      ['DELETE /v1/chatkit/threads/t1', { method: 'DELETE', url: '/v1/chatkit/threads/t1' }],
      ['GET /api/tasks', { method: 'GET', url: '/api/tasks' }],
      ['GET /v1/runs', { method: 'GET', url: '/v1/runs' }],
      ['POST /api/ai/task-credentials', { method: 'POST', url: '/api/ai/task-credentials' }],
      ['POST /api/ai/gateway/providers/openai/disconnect', { method: 'POST', url: '/api/ai/gateway/providers/openai/disconnect' }],
      ['GET /api/pod/settings', { method: 'GET', url: '/api/pod/settings' }],
      ['GET /api/matrix/rooms', { method: 'GET', url: '/api/matrix/rooms' }],
      ['POST /v1/models', { method: 'POST', url: '/v1/models' }],
      ['GET /v1/chat/completions', { method: 'GET', url: '/v1/chat/completions' }],
      ['path traversal /v1/chatkit/../models', { method: 'GET', url: '/v1/chatkit/../models' }],
      ['protocol-relative //evil.example/v1/models', { method: 'GET', url: '//evil.example/v1/models' }],
      ['missing url', { method: 'GET' }],
      ['missing method', { url: '/v1/models' }],
      ['missing url and method', {}],
    ] as Array<[string, { method?: string; url?: string }]>) {
      const req = bearerRequest(boundToken, opts);
      // Must claim authentication so MultiAuthenticator terminates with 401 instead of falling through.
      expect(authenticator.canAuthenticate(req), label).toBe(true);
      await expect(authenticator.authenticate(req), label).resolves.toMatchObject({
        success: false,
        statusCode: 401,
        category: 'invalid_credentials',
      });
    }

    // Extra non-inference scopes on a taskCredential token are rejected even on allowlisted routes.
    await expect(authenticator.authenticate(bearerRequest(overScopedBoundToken, { method: 'GET', url: '/v1/models' })))
      .resolves.toMatchObject({
        success: false,
        statusCode: 401,
        category: 'invalid_credentials',
      });

    // Scope-specific enforcement when authenticator accepts a narrower scope set.
    const modelsOnlyAuthenticator = new GatewayApiKeyAuthenticator({
      deployment: 'local',
      requiredScopes: ['models:read'],
      invocationTokenCodec: codec,
      invocationTokenAudience: 'http://127.0.0.1:3000',
      now: () => new Date('2026-08-25T00:02:00.000Z'),
    });
    const modelsOnlyToken = codec.encode({
      deployment: 'local',
      audience: 'http://127.0.0.1:3000',
      issuer: 'http://127.0.0.1:3000',
      webId: owner,
      scopes: ['models:read'],
      issuedAt,
      expiresAt,
      taskCredential: { credentialRef: 'taskcred_bg_9', version: 5 },
    });
    await expect(modelsOnlyAuthenticator.authenticate(bearerRequest(modelsOnlyToken, { method: 'GET', url: '/v1/models' })))
      .resolves.toMatchObject({ success: true });
    await expect(modelsOnlyAuthenticator.authenticate(bearerRequest(modelsOnlyToken, { method: 'POST', url: '/v1/chat/completions' })))
      .resolves.toMatchObject({ success: false, statusCode: 401 });

    // Legacy tokens without taskCredential keep existing behavior unchanged.
    const legacyResult = await authenticator.authenticate(bearerRequest(legacyToken));
    expect(legacyResult.success).toBe(true);
    if (!legacyResult.success || legacyResult.context?.type !== 'solid') {
      throw new Error('Expected legacy invocation token authentication to succeed');
    }
    expect(legacyResult.context.taskCredential).toBeUndefined();

    // Worker taskCredential token (even with signed worker actor) MUST get 401 on SPARQL and standard task/report control routes.
    const workerActorToken = codec.encode({
      deployment: 'local',
      audience: 'http://127.0.0.1:3000',
      issuer: 'http://127.0.0.1:3000',
      webId: owner,
      scopes: ['models:read', 'inference:write'],
      issuedAt,
      expiresAt,
      taskCredential: { credentialRef: 'taskcred_bg_9', version: 5 },
      actor: {
        agentRole: 'worker',
        agentId: 'worker-coder',
        runId: 'task/t2/2026/12/03/runs.ttl#run_w_1',
        threadId: 'task/t2/index.ttl#thread_2',
        taskId: 'index.ttl#t2',
      },
    });
    const workerInferenceRes = await authenticator.authenticate(bearerRequest(workerActorToken, { method: 'POST', url: '/v1/chat/completions' }));
    expect(workerInferenceRes).toMatchObject({
      success: true,
      context: {
        type: 'solid',
        webId: owner,
        actor: {
          agentRole: 'worker',
          agentId: 'worker-coder',
        },
      },
    });
    // Worker taskCredential token (without sparql:read) MUST get 401 on Solid Pod URLs and legacy API routes.
    for (const token of [boundToken, workerActorToken]) {
      for (const [method, url] of [
        ['GET', '/v1/pod/sparql/schema'],
        ['POST', '/v1/pod/sparql'],
        ['POST', '/api/tasks'],
        ['POST', '/api/tasks/task_1/cancel'],
        ['POST', '/api/reports'],
        ['POST', '/alice/.data/-/sparql'],
        ['GET', '/alice/notes/item.ttl'],
        ['PATCH', '/alice/.data/task/index.ttl'],
        ['PATCH', '/alice/.data/reports/2026/12/03/reports.ttl'],
        ['DELETE', '/alice/notes/item.ttl'],
      ] as const) {
        await expect(authenticator.authenticate(bearerRequest(token, { method, url })), `worker ${method} ${url}`)
          .resolves.toMatchObject({ success: false, statusCode: 401 });
      }
    }

    // Worker with sparql:read scope is allowed read-only Solid Pod SPARQL/GET/HEAD,
    // while STILL rejected on task/report mutations and DELETE!
    const workerReadOnlyToken = codec.encode({
      deployment: 'local',
      audience: 'http://127.0.0.1:3000',
      issuer: 'http://127.0.0.1:3000',
      webId: owner,
      scopes: ['models:read', 'inference:write', 'sparql:read'],
      issuedAt,
      expiresAt,
      taskCredential: { credentialRef: 'taskcred_bg_9', version: 5 },
      actor: {
        agentRole: 'worker',
        agentId: 'worker-reader',
        runId: 'task/t2/2026/12/03/runs.ttl#run_w_2',
        threadId: 'task/t2/index.ttl#thread_2',
        taskId: 'index.ttl#t2',
      },
    });
    for (const [method, url] of [
      ['POST', '/alice/.data/-/sparql'],
      ['POST', '/alice/notes/-/sparql'],
      ['GET', '/alice/notes/item.ttl'],
      ['HEAD', '/alice/notes/item.ttl'],
    ] as const) {
      await expect(authenticator.authenticate(bearerRequest(workerReadOnlyToken, { method, url })), `worker-ro ${method} ${url}`)
        .resolves.toMatchObject({ success: true });
    }
    for (const [method, url] of [
      ['PATCH', '/alice/.data/task/index.ttl'],
      ['PUT', '/alice/.data/task/index.ttl'],
      ['PATCH', '/alice/.data/reports/2026/12/03/reports.ttl'],
      ['PUT', '/alice/.data/reports/2026/12/03/reports.ttl'],
      ['DELETE', '/alice/notes/item.ttl'],
      ['POST', '/api/tasks'],
      ['POST', '/v1/pod/sparql'],
    ] as const) {
      await expect(authenticator.authenticate(bearerRequest(workerReadOnlyToken, { method, url })), `worker-ro denied ${method} ${url}`)
        .resolves.toMatchObject({ success: false, statusCode: 401 });
    }

    // SuperAgent actor token allows pure Solid Pod URLs + inference, while rejecting legacy REST wrappers & non-allowlisted paths!
    const superAgentToken = codec.encode({
      deployment: 'local',
      audience: 'http://127.0.0.1:3000',
      issuer: 'http://127.0.0.1:3000',
      webId: owner,
      scopes: ['models:read', 'inference:write', 'sparql:read', 'orchestrate:tasks'],
      issuedAt,
      expiresAt,
      taskCredential: { credentialRef: 'taskcred_bg_9', version: 5 },
      actor: {
        agentRole: 'superagent',
        agentId: 'superagent',
        runId: 'task/t1/2026/12/03/runs.ttl#run_sa_1',
        threadId: 'task/t1/index.ttl#thread_1',
        taskId: 'index.ttl#t1',
      },
    });
    for (const [method, url] of [
      ['GET', '/v1/models'],
      ['POST', '/v1/chat/completions'],
      ['POST', '/alice/.data/-/sparql'],
      ['POST', '/alice/notes/-/sparql'],
      ['GET', '/alice/notes/item.ttl'],
      ['HEAD', '/alice/notes/item.ttl'],
      ['PATCH', '/alice/.data/task/index.ttl'],
      ['PUT', '/alice/.data/task/index.ttl'],
      ['PATCH', '/alice/.data/reports/2026/12/03/reports.ttl'],
      ['PUT', '/alice/.data/reports/2026/12/03/reports.ttl'],
    ] as const) {
      const res = await authenticator.authenticate(bearerRequest(superAgentToken, { method, url }));
      expect(res, `superagent ${method} ${url}`).toMatchObject({
        success: true,
        context: {
          type: 'solid',
          webId: owner,
          actor: {
            agentRole: 'superagent',
            agentId: 'superagent',
            runId: 'task/t1/2026/12/03/runs.ttl#run_sa_1',
          },
        },
      });
    }
    for (const [method, url] of [
      ['POST', '/v1/pod/sparql'],
      ['GET', '/v1/pod/sparql/schema'],
      ['POST', '/api/tasks'],
      ['POST', '/api/tasks/index.ttl%23task_2/cancel'],
      ['POST', '/api/reports'],
      ['POST', '/v1/chatkit'],
      ['GET', '/api/tasks'],
      ['PATCH', '/api/tasks'],
      ['POST', '/api/tasks/stop'],
      ['POST', '/api/ai/task-credentials'],
      ['GET', '/api/ai/gateway/keys'],
      ['DELETE', '/alice/.data/task/index.ttl'],
      ['DELETE', '/alice/notes/item.ttl'],
      ['PATCH', '/alice/notes/item.ttl'],
      ['PUT', '/alice/.data/runs.ttl'],
      ['GET', '/.well-known/openid-configuration'],
      ['POST', '/%61pi/tasks'],
      ['GET', '/%761/admin'],
      ['GET', '/%73ervice/logs'],
      ['GET', '/alice/../bob/notes/item.ttl'],
      ['GET', '/alice/%2e%2e/bob/notes/item.ttl'],
      ['POST', '/v1/superagent/tasks/dispatch'],
    ] as const) {
      await expect(authenticator.authenticate(bearerRequest(superAgentToken, { method, url })), `superagent denied ${method} ${url}`)
        .resolves.toMatchObject({ success: false, statusCode: 401 });
    }
  });
});

function memoryGatewayRepository(record: GatewayAccessKeyRecord): GatewayAccessKeyRepository {
  return {
    createKeyId: vi.fn((_owner: string, _deployment: GatewayDeployment) => record.id),
    create: vi.fn(async () => record),
    findById: vi.fn(async (id: string) => id === record.id ? record : undefined),
    listByOwner: vi.fn(async () => [record]),
    setEnabled: vi.fn(async () => record),
    revoke: vi.fn(async () => record),
    delete: vi.fn(async () => true),
    revealPlaintext: vi.fn(async () => undefined),
    touchLastUsed: vi.fn(async () => {}),
  };
}

function bearerRequest(token: string, options: { method?: string; url?: string } = {}): IncomingMessage {
  return {
    ...(options.method !== undefined ? { method: options.method } : {}),
    ...(options.url !== undefined ? { url: options.url } : {}),
    headers: {
      authorization: `Bearer ${token}`,
    },
  } as IncomingMessage;
}
