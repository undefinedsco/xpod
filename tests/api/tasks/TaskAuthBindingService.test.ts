import { describe, expect, it, vi } from 'vitest';
import type { IncomingMessage } from 'node:http';

import {
  TaskAuthBindingService,
  TaskAuthBindingStatus,
} from '../../../src/api/tasks/TaskAuthBinding';
import type { StoreContext } from '../../../src/api/chatkit/store';
import { OwnerPodAccess, POD_INTERFACE_KEY_REJECTED } from '../../../src/api/ai-gateway/pod/OwnerPodAccess';
import { AiConnectionsInvocationKeyIssuer } from '../../../src/api/ai-gateway/auth/AiConnectionsInvocationKeyIssuer';
import { AesInvocationTokenCodec } from '../../../src/api/ai-gateway/auth/InvocationTokenCodec';
import { GatewayApiKeyAuthenticator } from '../../../src/api/ai-gateway/auth/GatewayApiKeyAuthenticator';
import { createTestSolidSessions } from '../../helpers/solidSessions';
import type { TaskCredentialSource } from '../../../src/api/ai-gateway/pod/OwnerPodAccess';

const OWNER = 'https://pod.example/alice/profile/card#me';
const OTHER_OWNER = 'https://pod.example/bob/profile/card#me';
const GRANT_ID = 'taskcred_bound_1';
const LEGACY_BINDING_ID = 'task-auth_legacy_1';

type Context = StoreContext & { userId: string };

function source(overrides: Partial<TaskCredentialSource> = {}): TaskCredentialSource {
  return {
    activeFor: vi.fn(async () => undefined),
    forRef: vi.fn(async () => ({
      credentialRef: GRANT_ID,
      version: 3,
      clientId: 'task-client',
      clientSecret: 'task-secret',
    })),
    ...overrides,
  };
}

/** A repository whose Pod-stored credential would be a different, legacy credential. */
function repository(credential: Record<string, unknown> | undefined) {
  return {
    saveTaskAuthCredential: vi.fn(),
    loadTaskAuthCredential: vi.fn(async () => credential),
  } as never;
}

/** The context an unattended run restores: it names the owner, and may carry no caller auth. */
function restoredContext(webId: string = OWNER): Context {
  return {
    userId: webId,
    auth: { type: 'solid', webId },
  } as Context;
}

const legacyCredential = {
  id: LEGACY_BINDING_ID,
  service: 'task-auth',
  status: 'active',
  apiKey: `sk-${Buffer.from('legacy-client:legacy-secret').toString('base64')}`,
};

describe('TaskAuthBindingService.resolveRunContext', () => {
  it('resolves a binding id that names a task-layer grant without reading the Pod', async () => {
    const taskCredentials = source();
    const store = repository(legacyCredential);
    const service = new TaskAuthBindingService({ repository: store, taskCredentials });

    const resolved = await service.resolveRunContext(GRANT_ID, { userId: OWNER } as Context);

    expect(resolved).toMatchObject({
      userId: OWNER,
      taskCredential: { credentialRef: GRANT_ID, version: 3 },
      auth: {
        type: 'solid',
        webId: OWNER,
        clientId: 'task-client',
        clientSecret: 'task-secret',
        viaApiKey: true,
        taskCredential: { credentialRef: GRANT_ID, version: 3 },
      },
    });
    expect(taskCredentials.forRef).toHaveBeenCalledWith({ credentialRef: GRANT_ID, ownerWebId: OWNER });
    expect((store as unknown as { loadTaskAuthCredential: ReturnType<typeof vi.fn> }).loadTaskAuthCredential)
      .not.toHaveBeenCalled();
  });

  it('asks for the grant of the binding owner, not of whoever triggered the run', async () => {
    const taskCredentials = source();
    const service = new TaskAuthBindingService({ repository: repository(undefined), taskCredentials });

    await service.resolveRunContext(GRANT_ID, { userId: OTHER_OWNER } as Context);

    expect(taskCredentials.forRef).toHaveBeenCalledWith({ credentialRef: GRANT_ID, ownerWebId: OTHER_OWNER });
  });

  it('falls back to the stored credential while bindings still name no grant', async () => {
    const taskCredentials = source({ forRef: vi.fn(async () => undefined) });
    const service = new TaskAuthBindingService({ repository: repository(legacyCredential), taskCredentials });

    const resolved = await service.resolveRunContext(LEGACY_BINDING_ID, restoredContext());

    expect(resolved).toMatchObject({ auth: { clientId: 'legacy-client', clientSecret: 'legacy-secret' } });
  });

  it('fails closed when a grant-shaped reference no longer resolves', async () => {
    // The grant exists for this owner but is revoked or expired, so the source refuses it.
    const taskCredentials = source({ forRef: vi.fn(async () => undefined) });
    const load = vi.fn(async () => legacyCredential);
    const service = new TaskAuthBindingService({
      repository: { saveTaskAuthCredential: vi.fn(), loadTaskAuthCredential: load } as never,
      taskCredentials,
    });

    // Falling back to the Pod-stored secret here would resurrect access the user revoked.
    await expect(service.resolveRunContext('taskcred_revoked', restoredContext())).resolves.toBeUndefined();
    expect(taskCredentials.forRef).toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });

  it('keeps working with no task layer wired at all', async () => {
    const load = vi.fn(async () => legacyCredential);
    const service = new TaskAuthBindingService({
      repository: { saveTaskAuthCredential: vi.fn(), loadTaskAuthCredential: load } as never,
    });

    const resolved = await service.resolveRunContext(LEGACY_BINDING_ID, restoredContext());

    expect(resolved).toMatchObject({ auth: { clientId: 'legacy-client' } });
    expect(load).toHaveBeenCalledWith(LEGACY_BINDING_ID, restoredContext());
  });

  it('reports an unknown binding rather than inventing access', async () => {
    const service = new TaskAuthBindingService({
      repository: repository(undefined),
      taskCredentials: source({ forRef: vi.fn(async () => undefined) }),
    });

    await expect(service.resolveRunContext('taskcred_missing', { userId: OWNER } as Context))
      .resolves.toBeUndefined();
  });

  it('does not resolve a revoked stored credential', async () => {
    const service = new TaskAuthBindingService({
      repository: repository({ ...legacyCredential, status: 'revoked' }),
    });

    await expect(service.resolveRunContext(LEGACY_BINDING_ID, restoredContext())).resolves.toBeUndefined();
    expect(TaskAuthBindingStatus.REVOKED).toBe('revoked');
  });
});


describe('TaskAuthBindingService credential-bound context', () => {
  const selected = 'https://pods.example/mini/';
  const selectedAlias = 'https://pods.example/mini-alias/';
  const other = 'https://pods.example/hosted/';

  it.each([GRANT_ID, LEGACY_BINDING_ID])('keeps the verified Pod selected by the caller when restoring %s', async bindingId => {
    const podBaseUrlResolver = vi.fn(async (owner: string, requested?: string) =>
      owner === OWNER && requested === selectedAlias ? selected : other);
    const service = new TaskAuthBindingService({
      repository: repository(legacyCredential), taskCredentials: source(), podBaseUrlResolver,
    });
    const previous = { userId: OWNER, auth: {
      type: 'solid', webId: OWNER, requestedPodUrl: selectedAlias, authorizedPodUrl: selected,
      accessToken: 'old-token', dpopProof: 'old-proof',
    } };

    const resolved = await service.resolveRunContext(bindingId, previous);

    expect(podBaseUrlResolver).toHaveBeenCalledWith(OWNER, selectedAlias);
    expect(resolved?.auth).toMatchObject({ webId: OWNER, authorizedPodUrl: selected });
    expect(resolved?.auth).not.toHaveProperty('requestedPodUrl');
    expect(resolved?.auth).not.toHaveProperty('accessToken');
    expect(resolved?.auth).not.toHaveProperty('dpopProof');
  });

  it('rejects a selection that exceeds the original gateway credential before reading a grant', async () => {
    const taskCredentials = source();
    const podBaseUrlResolver = vi.fn(async () => selected);
    const service = new TaskAuthBindingService({
      repository: repository(legacyCredential), taskCredentials, podBaseUrlResolver,
    });

    await expect(service.resolveRunContext(GRANT_ID, {
      userId: OWNER, auth: { type: 'solid', webId: OWNER, requestedPodUrl: selected, viaGatewayApiKey: true },
    })).resolves.toBeUndefined();
    expect(podBaseUrlResolver).not.toHaveBeenCalled();
    expect(taskCredentials.forRef).not.toHaveBeenCalled();
  });

  it('preserves the exact grant and drops the previous caller transport and database caches', async () => {
    const service = new TaskAuthBindingService({ repository: repository(undefined), taskCredentials: source() });
    const previous = { ...restoredContext(), _cachedDb: {}, _cachedDbPromise: Promise.resolve({}),
      _cachedFetch: vi.fn(), _cachedAuth: {}, _cachedWebId: OWNER, _cachedPodBaseUrl: 'https://pod.example/alice/',
      _threadSurfaceIdCache: new Map(), _threadMetadataCache: new Map(), podBaseUrl: 'https://pod.example/alice/' };
    const resolved = await service.resolveRunContext(GRANT_ID, previous);
    expect(resolved?.taskCredential).toEqual({ credentialRef: GRANT_ID, version: 3 });
    for (const key of ['_cachedDb', '_cachedDbPromise', '_cachedFetch', '_cachedAuth', '_cachedWebId',
      '_threadSurfaceIdCache', '_threadMetadataCache']) {
      expect(resolved).not.toHaveProperty(key);
      expect(previous).toHaveProperty(key);
    }
    expect(resolved?.podBaseUrl).toBe(previous.podBaseUrl);
  });
});


describe('Task binding to retained Pod fetch', () => {
  it('renews the frozen grant after clearing caller caches and rejects revocation before dispatch', async () => {
    let now = 1_000_000;
    let revoked = false;
    let tokenCount = 0;
    const wireAuthorizations: string[] = [];
    const credential = { credentialRef: GRANT_ID, version: 3, clientId: 'task-client', clientSecret: 'task-secret' };
    const taskCredentials = source({ forRef: vi.fn(async () => revoked ? undefined : credential) });
    const wire: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/.oidc/token')) {
        expect(new Headers(init?.headers).get('authorization')).toBe(`Basic ${Buffer.from('task-client:task-secret').toString('base64')}`);
        return Response.json({ access_token: `task-token-${++tokenCount}`, token_type: 'DPoP', expires_in: 60, webid: OWNER });
      }
      wireAuthorizations.push(new Headers(init?.headers).get('authorization')!);
      return new Response('private task payload');
    };
    const binding = new TaskAuthBindingService({ repository: repository(legacyCredential), taskCredentials });
    const previous = { ...restoredContext(), _cachedFetch: vi.fn(), _cachedDb: {}, _cachedAuth: {} };
    const context = await binding.resolveRunContext(GRANT_ID, previous);
    expect(context).not.toHaveProperty('_cachedFetch');
    expect(context).not.toHaveProperty('_cachedDb');
    const access = new OwnerPodAccess({ taskCredentials, fetch: wire,
      sessions: createTestSolidSessions({ tokenEndpoint: 'https://pod.example/.oidc/token', fetch: wire, now: () => now }),
    });
    const held = (await access.getPodFetch(OWNER, context))!;
    expect(await (await held('https://pod.example/alice/private')).text()).toBe('private task payload');
    now += 45_000;
    expect(await (await held('https://pod.example/alice/private')).text()).toBe('private task payload');
    expect(tokenCount).toBe(2);
    expect(wireAuthorizations).toEqual(['DPoP task-token-1', 'DPoP task-token-2']);
    revoked = true;
    await expect(held('https://pod.example/alice/private', { method: 'POST', body: 'must not dispatch' })).rejects.toThrow(POD_INTERFACE_KEY_REJECTED);
    expect(tokenCount).toBe(2);
    expect(wireAuthorizations).toHaveLength(2);
    expect(previous._cachedFetch).not.toHaveBeenCalled();
    expect(taskCredentials.forRef).toHaveBeenCalledWith({ credentialRef: GRANT_ID, ownerWebId: OWNER, version: 3 });
  });

  it('issues scoped xpod_inv_v1 for task runs, authenticates on gateway, and revokes Pod access immediately on rotation or revocation', async () => {
    let activeVersion: number | undefined = 3;
    const taskCredentials = source({
      forRef: vi.fn(async ({ credentialRef, ownerWebId, version }) => {
        if (credentialRef !== GRANT_ID || ownerWebId !== OWNER || activeVersion === undefined) {
          return undefined;
        }
        if (version !== undefined && version !== activeVersion) {
          return undefined;
        }
        return { credentialRef: GRANT_ID, version: activeVersion, clientId: 'task-client', clientSecret: 'task-secret-do-not-leak' };
      }),
    });
    const wire: typeof fetch = async (input) => {
      if (String(input).endsWith('/.oidc/token')) {
        return Response.json({ access_token: 'pod-access-token', token_type: 'DPoP', expires_in: 300, webid: OWNER });
      }
      return new Response('ai-connections-pod-data', { status: 200 });
    };

    const binding = new TaskAuthBindingService({ repository: repository(undefined), taskCredentials });
    const runContext = await binding.resolveRunContext(GRANT_ID, restoredContext());
    expect(runContext).toBeDefined();

    const now = new Date('2026-08-25T00:00:00.000Z');
    const codec = new AesInvocationTokenCodec({ active: { kid: 'active', secret: 'sec2-secret' } });
    const issuer = new AiConnectionsInvocationKeyIssuer({
      codec,
      deployment: 'local',
      baseUrl: 'http://127.0.0.1:3000/v1',
      audience: 'http://127.0.0.1:3000',
      now: () => now,
    });
    const issued = await issuer.issue(runContext!);
    expect(issued.apiKey).toMatch(/^xpod_inv_v1\./);
    expect(issued.apiKey.startsWith('sk-')).toBe(false);
    expect(issued.apiKey).not.toContain('task-secret-do-not-leak');

    const authenticator = new GatewayApiKeyAuthenticator({
      deployment: 'local',
      invocationTokenCodec: codec,
      invocationTokenAudience: 'http://127.0.0.1:3000',
      now: () => new Date(now.getTime() + 60_000),
    });
    const authResult = await authenticator.authenticate({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${issued.apiKey}` },
    } as IncomingMessage);
    expect(authResult.success).toBe(true);
    if (!authResult.success || authResult.context?.type !== 'solid') {
      throw new Error('Expected gateway authentication to succeed');
    }
    expect(authResult.context.internalInvocation).toBe(true);
    expect(authResult.context.scopes).toEqual(['models:read', 'inference:write']);
    expect(authResult.context.taskCredential).toEqual({ credentialRef: GRANT_ID, version: 3 });

    // The same task invocation token must be rejected with 401 on non-inference routes.
    await expect(authenticator.authenticate({
      method: 'POST',
      url: '/v1/chatkit',
      headers: { authorization: `Bearer ${issued.apiKey}` },
    } as IncomingMessage)).resolves.toMatchObject({ success: false, statusCode: 401 });
    await expect(authenticator.authenticate({
      method: 'GET',
      url: '/api/tasks',
      headers: { authorization: `Bearer ${issued.apiKey}` },
    } as IncomingMessage)).resolves.toMatchObject({ success: false, statusCode: 401 });

    const access = new OwnerPodAccess({
      taskCredentials,
      fetch: wire,
      sessions: createTestSolidSessions({ tokenEndpoint: 'https://pod.example/.oidc/token', fetch: wire }),
    });
    const podFetch = await access.getPodFetch(OWNER, { auth: authResult.context });
    expect(podFetch).toBeTypeOf('function');
    expect(await (await podFetch!('https://pod.example/alice/settings/credentials.ttl')).text()).toBe('ai-connections-pod-data');

    // Rotate task credential version 3 -> 4: old xpod_inv_v1 immediately loses Pod access before TTL expiry.
    activeVersion = 4;
    await expect(access.getPodFetch(OWNER, { auth: authResult.context })).resolves.toBeUndefined();

    // Revoke task credential: still denied.
    activeVersion = undefined;
    await expect(access.getPodFetch(OWNER, { auth: authResult.context })).resolves.toBeUndefined();
  });
});
