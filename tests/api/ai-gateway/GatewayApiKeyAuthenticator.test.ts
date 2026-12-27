import { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { AesInvocationTokenCodec } from '../../../src/api/ai-gateway/auth/InvocationTokenCodec';
import { resolveOwnerPodBaseUrl } from '../../../src/api/ai-gateway/pod/PodBaseUrlResolver';
import { GatewayApiKeyAuthenticator } from '../../../src/api/ai-gateway/auth/GatewayApiKeyAuthenticator';
import {
  canManageGatewayKeys,
  isInternalGatewayInvocationPrincipal,
} from '../../../src/api/ai-gateway/auth/GatewayPrincipal';

const WEB_ID = 'https://pod.example/alice/profile/card#me';
const AUDIENCE = 'https://xpod.example';
const NOW = new Date('2026-08-25T01:00:00.000Z');

const codec = new AesInvocationTokenCodec({
  active: { kid: 'active', secret: 'invocation-token-secret' },
});

function invocationToken(patch: Partial<Parameters<AesInvocationTokenCodec['encode']>[0]> = {}): string {
  return codec.encode({
    deployment: 'local',
    audience: AUDIENCE,
    issuer: AUDIENCE,
    webId: WEB_ID,
    scopes: ['models:read', 'inference:write'],
    issuedAt: new Date('2026-08-25T00:59:00.000Z'),
    expiresAt: new Date('2026-08-25T01:04:00.000Z'),
    jti: 'invocation-jti-0001',
    ...patch,
  });
}

function authenticator(): GatewayApiKeyAuthenticator {
  return new GatewayApiKeyAuthenticator({
    deployment: 'local',
    invocationTokenCodec: codec,
    invocationTokenAudience: AUDIENCE,
    now: () => NOW,
  });
}

describe('GatewayApiKeyAuthenticator', () => {
  it('authenticates AI-Connections invocation tokens and marks them internal', async () => {
    const token = invocationToken();
    const result = await authenticator().authenticate(bearerRequest(token));

    expect(result.success).toBe(true);
    if (!result.context || result.context.type !== 'solid') {
      throw new Error('Expected invocation authentication to return a Solid auth context.');
    }
    expect(result.context.webId).toBe(WEB_ID);
    expect(result.context).toMatchObject({
      viaGatewayApiKey: true,
      internalInvocation: true,
      gatewayKeyId: 'invocation-jti-0001',
      scopes: ['models:read', 'inference:write'],
      tokenType: 'Bearer',
    });
    expect(result.context.gatewayRuntimeAccess).toBeUndefined();
    expect(isInternalGatewayInvocationPrincipal(result.context)).toBe(true);
    expect(canManageGatewayKeys(result.context)).toBe(false);
  });

  it('carries the signed Pod binding onto the invocation context', async () => {
    const bound = await authenticator().authenticate(
      bearerRequest(invocationToken({ podUrl: 'https://storage.example/alice/' })),
    );
    expect(bound.success).toBe(true);
    expect(bound.context).toMatchObject({ authorizedPodUrl: 'https://storage.example/alice/' });

    const unbound = await authenticator().authenticate(bearerRequest(invocationToken()));
    expect(unbound.success).toBe(true);
    expect(unbound.context).not.toHaveProperty('authorizedPodUrl');
  });

  it('refuses a requested Pod URL that the invocation binding does not authorize', async () => {
    const resolver = async () => 'https://storage.example/alice/';
    const base = {
      type: 'solid' as const,
      webId: WEB_ID,
      viaGatewayApiKey: true as const,
      gatewayRuntimeAccess: true as const,
    };

    await expect(resolveOwnerPodBaseUrl(WEB_ID, resolver, {
      ...base,
      requestedPodUrl: 'https://foreign.example/alice/',
    })).rejects.toThrow('service_access_missing');

    await expect(resolveOwnerPodBaseUrl(WEB_ID, resolver, {
      ...base,
      requestedPodUrl: 'https://storage.example/alice/',
      authorizedPodUrl: 'https://storage.example/alice/',
    })).resolves.toBe('https://storage.example/alice/');
  });

  it('fingerprints the bearer it accepted', async () => {
    const token = invocationToken();
    const result = await authenticator().authenticate(bearerRequest(token));

    expect(result.context).toMatchObject({
      gatewayKeyFingerprint: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
    });
    expect((result.context as { gatewayKeyFingerprint: string }).gatewayKeyFingerprint)
      .not.toContain(token);
  });

  it.each([
    ['expired', { issuedAt: new Date('2026-08-25T00:40:00.000Z'), expiresAt: new Date('2026-08-25T00:45:00.000Z') }],
    ['wrong scope', { scopes: ['models:read'] }],
    ['wrong deployment', { deployment: 'cloud' as const }],
    ['wrong audience', { audience: 'https://other.example' }],
  ])('rejects a %s invocation token with the invocation error code', async (_label, patch) => {
    const result = await authenticator().authenticate(bearerRequest(invocationToken(patch)));

    expect(result).toMatchObject({
      success: false,
      error: 'Invalid gateway API key',
      statusCode: 401,
      category: 'invalid_credentials',
    });
    expect(result).not.toHaveProperty('context');
  });

  it('rejects an invocation token signed with another secret', async () => {
    const other = new AesInvocationTokenCodec({
      active: { kid: 'active', secret: 'another-invocation-secret' },
    });
    const foreign = other.encode({
      deployment: 'local',
      audience: AUDIENCE,
      issuer: AUDIENCE,
      webId: WEB_ID,
      scopes: ['models:read', 'inference:write'],
      issuedAt: new Date('2026-08-25T00:59:00.000Z'),
      expiresAt: new Date('2026-08-25T01:04:00.000Z'),
    });

    const result = await authenticator().authenticate(bearerRequest(foreign));

    expect(result).toMatchObject({
      success: false,
      error: 'Invalid gateway API key',
      statusCode: 401,
      category: 'invalid_credentials',
    });
  });

  it('no longer claims or accepts retired gateway API keys', async () => {
    // Nothing issues `xpod_gw_v1_*` any more; the bearer must not be claimed here so that it
    // falls through to the client-credentials authenticator and fails closed.
    const gatewayKey = 'xpod_gw_v1_local_gak_locator_secret';
    const subject = authenticator();

    expect(subject.canAuthenticate(bearerRequest(gatewayKey))).toBe(false);
    await expect(subject.authenticate(bearerRequest(gatewayKey))).resolves.toMatchObject({
      success: false,
      statusCode: 401,
      category: 'invalid_credentials',
    });
  });

  it('only claims the invocation token prefix', () => {
    const subject = authenticator();

    expect(subject.canAuthenticate(bearerRequest(invocationToken()))).toBe(true);
    expect(subject.canAuthenticate({ headers: {} } as IncomingMessage)).toBe(false);
    expect(subject.canAuthenticate(bearerRequest('sk-Y2xpZW50OnNlY3JldA=='))).toBe(false);
  });

  it('authenticates taskCredential xpod_inv_v1 tokens only on allowlisted inference routes and methods', async () => {
    const owner = 'https://pod.example/alice/profile/card#me';
    const localCodec = new AesInvocationTokenCodec({
      active: { kid: 'active', secret: 'gateway-invocation-secret' },
    });
    const issuedAt = new Date('2026-08-25T00:00:00.000Z');
    const expiresAt = new Date('2026-08-25T00:10:00.000Z');
    const boundToken = localCodec.encode({
      deployment: 'local',
      audience: 'http://127.0.0.1:3000',
      issuer: 'http://127.0.0.1:3000',
      webId: owner,
      scopes: ['models:read', 'inference:write'],
      issuedAt,
      expiresAt,
      taskCredential: { credentialRef: 'taskcred_bg_9', version: 5 },
    });
    const overScopedBoundToken = localCodec.encode({
      deployment: 'local',
      audience: 'http://127.0.0.1:3000',
      issuer: 'http://127.0.0.1:3000',
      webId: owner,
      scopes: ['models:read', 'inference:write', 'acceptance:read'],
      issuedAt,
      expiresAt,
      taskCredential: { credentialRef: 'taskcred_bg_9', version: 5 },
    });
    const legacyToken = localCodec.encode({
      deployment: 'local',
      audience: 'http://127.0.0.1:3000',
      issuer: 'http://127.0.0.1:3000',
      webId: owner,
      scopes: ['models:read', 'inference:write'],
      issuedAt,
      expiresAt,
    });
    const taskAuthenticator = new GatewayApiKeyAuthenticator({
      deployment: 'local',
      invocationTokenCodec: localCodec,
      invocationTokenAudience: 'http://127.0.0.1:3000',
      now: () => new Date('2026-08-25T00:02:00.000Z'),
    });

    for (const [method, url] of [
      ['GET', '/v1/models'],
      ['GET', '/v1/models?limit=10'],
      ['POST', '/v1/chat/completions'],
      ['POST', '/v1/responses'],
      ['POST', '/v1/messages'],
      ['POST', '/v1/audio/transcriptions'],
      ['POST', '/v1/audio/transcriptions?response_format=json'],
      ['POST', '/v1/audio/speech'],
      ['POST', '/v1/audio/speech?format=mp3'],
    ] as const) {
      const req = bearerRequest(boundToken, { method, url });
      expect(taskAuthenticator.canAuthenticate(req)).toBe(true);
      const boundResult = await taskAuthenticator.authenticate(req);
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
      ['GET /v1/audio/transcriptions', { method: 'GET', url: '/v1/audio/transcriptions' }],
      ['GET /v1/audio/speech', { method: 'GET', url: '/v1/audio/speech' }],
      ['POST /v1/audio/transcriptions/', { method: 'POST', url: '/v1/audio/transcriptions/' }],
      ['POST /v1/audio/speech/', { method: 'POST', url: '/v1/audio/speech/' }],
      ['POST /v1/audio/unknown', { method: 'POST', url: '/v1/audio/unknown' }],
      ['path traversal /v1/chatkit/../models', { method: 'GET', url: '/v1/chatkit/../models' }],
      ['protocol-relative //evil.example/v1/models', { method: 'GET', url: '//evil.example/v1/models' }],
      ['missing url', { method: 'GET' }],
      ['missing method', { url: '/v1/models' }],
      ['missing url and method', {}],
    ] as Array<[string, { method?: string; url?: string }]>) {
      const req = bearerRequest(boundToken, opts);
      // Must claim authentication so MultiAuthenticator terminates with 401 instead of falling through.
      expect(taskAuthenticator.canAuthenticate(req), label).toBe(true);
      await expect(taskAuthenticator.authenticate(req), label).resolves.toMatchObject({
        success: false,
        statusCode: 401,
        category: 'invalid_credentials',
      });
    }

    // Extra non-inference scopes on a taskCredential token are rejected even on allowlisted routes.
    await expect(taskAuthenticator.authenticate(bearerRequest(overScopedBoundToken, { method: 'GET', url: '/v1/models' })))
      .resolves.toMatchObject({
        success: false,
        statusCode: 401,
        category: 'invalid_credentials',
      });

    // Scope-specific enforcement when authenticator accepts a narrower scope set.
    const modelsOnlyAuthenticator = new GatewayApiKeyAuthenticator({
      deployment: 'local',
      requiredScopes: ['models:read'],
      invocationTokenCodec: localCodec,
      invocationTokenAudience: 'http://127.0.0.1:3000',
      now: () => new Date('2026-08-25T00:02:00.000Z'),
    });
    const modelsOnlyToken = localCodec.encode({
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
    const legacyResult = await taskAuthenticator.authenticate(bearerRequest(legacyToken));
    expect(legacyResult.success).toBe(true);
    if (!legacyResult.success || legacyResult.context?.type !== 'solid') {
      throw new Error('Expected legacy invocation token authentication to succeed');
    }
    expect(legacyResult.context.taskCredential).toBeUndefined();

    // Worker taskCredential token (even with signed worker actor) MUST get 401 on SPARQL and standard task/report control routes.
    const workerActorToken = localCodec.encode({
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
    const workerInferenceRes = await taskAuthenticator.authenticate(bearerRequest(workerActorToken, { method: 'POST', url: '/v1/chat/completions' }));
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
        await expect(taskAuthenticator.authenticate(bearerRequest(token, { method, url })), `worker ${method} ${url}`)
          .resolves.toMatchObject({ success: false, statusCode: 401 });
      }
    }

    // Worker with sparql:read scope is allowed read-only Solid Pod SPARQL/GET/HEAD,
    // while STILL rejected on task/report mutations and DELETE!
    const workerReadOnlyToken = localCodec.encode({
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
      await expect(taskAuthenticator.authenticate(bearerRequest(workerReadOnlyToken, { method, url })), `worker-ro ${method} ${url}`)
        .resolves.toMatchObject({ success: true });
    }
    for (const [method, url] of [
      ['PATCH', '/alice/.data/task/index.ttl'],
      ['PUT', '/alice/.data/task/index.ttl'],
      ['PATCH', '/alice/.data/reports/2026/12/03/reports.ttl'],
      ['PUT', '/alice/.data/reports/2026/12/03/reports.ttl'],
      ['POST', '/alice/.data/task/superagent-control'],
      ['DELETE', '/alice/notes/item.ttl'],
      ['POST', '/api/tasks'],
      ['POST', '/v1/pod/sparql'],
    ] as const) {
      await expect(taskAuthenticator.authenticate(bearerRequest(workerReadOnlyToken, { method, url })), `worker-ro denied ${method} ${url}`)
        .resolves.toMatchObject({ success: false, statusCode: 401 });
    }

    // SuperAgent actor token allows pure Solid Pod URLs + inference, while rejecting legacy REST wrappers & non-allowlisted paths!
    const superAgentToken = localCodec.encode({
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
      ['POST', '/alice/.data/task/superagent-control'],
      ['PATCH', '/alice/.data/task/index.ttl'],
      ['PUT', '/alice/.data/task/index.ttl'],
      ['PATCH', '/alice/.data/reports/2026/12/03/reports.ttl'],
      ['PUT', '/alice/.data/reports/2026/12/03/reports.ttl'],
    ] as const) {
      const res = await taskAuthenticator.authenticate(bearerRequest(superAgentToken, { method, url }));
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
      await expect(taskAuthenticator.authenticate(bearerRequest(superAgentToken, { method, url })), `superagent denied ${method} ${url}`)
        .resolves.toMatchObject({ success: false, statusCode: 401 });
    }
  });
});

function bearerRequest(token: string, options: { method?: string; url?: string } = {}): IncomingMessage {
  return {
    ...(options.method !== undefined ? { method: options.method } : {}),
    ...(options.url !== undefined ? { url: options.url } : {}),
    headers: {
      authorization: `Bearer ${token}`,
    },
  } as IncomingMessage;
}
