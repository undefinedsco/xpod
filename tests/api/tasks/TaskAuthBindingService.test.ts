import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IncomingMessage } from 'node:http';

import {
  TaskAuthBindingService,
  TaskAuthBindingStatus,
  type TaskCredentialStoreLike,
} from '../../../src/api/tasks/TaskAuthBinding';
import {
  getTaskCredentialDatabase,
  resetTaskCredentialDatabases,
} from '../../../src/api/tasks/TaskCredentialDatabase';
import { TaskCredentialStore } from '../../../src/api/tasks/TaskCredentialStore';
import { DeploymentRootKeyProvider, SecretCellVault } from '../../../src/security/secret-cell';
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

describe('TaskAuthBindingService.listActiveContexts', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    resetTaskCredentialDatabases();
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  function makeVault(): SecretCellVault {
    return new SecretCellVault({
      rootKeys: new DeploymentRootKeyProvider({
        activeKeyId: 'k1',
        keys: { k1: Buffer.alloc(32, 7) },
      }),
    });
  }

  it('returns an empty array when taskCredentialStore is unavailable', async () => {
    const service = new TaskAuthBindingService({ repository: repository(undefined) });
    await expect(service.listActiveContexts()).resolves.toEqual([]);
  });

  it('leases persisted active grants with recordUsage: false without polluting lastUsedAt and attaches taskCredential to both context and auth', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'xpod-tab-active-'));
    tempDirs.push(dir);
    const db = getTaskCredentialDatabase(`sqlite:${path.join(dir, 'tasks.sqlite')}`);
    const credStore = new TaskCredentialStore({ database: db, vault: makeVault() });

    const granted = await credStore.grant({
      ownerWebId: OWNER,
      issuer: 'https://pod.example/',
      clientId: 'alice-client',
      clientSecret: 'alice-secret',
      status: 'active',
    });
    // Grant for a different issuer should be ignored when taskCredentialIssuer is set.
    await credStore.grant({
      ownerWebId: OTHER_OWNER,
      issuer: 'https://other-issuer.example/',
      clientId: 'other-client',
      clientSecret: 'other-secret',
      status: 'active',
    });

    const leaseSpy = vi.spyOn(credStore, 'lease');
    const service = new TaskAuthBindingService<Context>({
      repository: repository(undefined),
      taskCredentialStore: credStore,
      taskCredentialIssuer: 'https://pod.example/',
    });

    const contexts = await service.listActiveContexts();
    expect(contexts).toHaveLength(1);
    expect(contexts[0]).toMatchObject({
      userId: OWNER,
      taskCredential: { credentialRef: granted.credentialRef, version: 1 },
      auth: {
        type: 'solid',
        webId: OWNER,
        clientId: 'alice-client',
        clientSecret: 'alice-secret',
        viaApiKey: true,
        taskCredential: { credentialRef: granted.credentialRef, version: 1 },
      },
    });
    expect(leaseSpy).toHaveBeenCalledWith({
      credentialRef: granted.credentialRef,
      ownerWebId: OWNER,
      version: 1,
      recordUsage: false,
    });

    // Verify lastUsedAt was NOT modified by background enumeration.
    const [summaryAfter] = await credStore.listForOwner(OWNER);
    expect(summaryAfter?.lastUsedAt).toBeUndefined();
  });

  it('isolates per-row lease errors so a corrupted or revoked grant never aborts listing other owners', async () => {
    const now = new Date('2026-06-01T00:00:00Z');
    const mockStore: TaskCredentialStoreLike = {
      listActive: vi.fn(async () => [
        {
          credentialRef: 'taskcred_broken',
          ownerWebId: OTHER_OWNER,
          issuer: 'https://pod.example/',
          clientId: 'broken-client',
          version: 1,
          status: 'active' as const,
          createdAt: now,
        },
        {
          credentialRef: 'taskcred_healthy',
          ownerWebId: OWNER,
          issuer: 'https://pod.example/',
          clientId: 'healthy-client',
          version: 2,
          status: 'active' as const,
          createdAt: now,
        },
      ]),
      lease: vi.fn(async (input) => {
        if (input.credentialRef === 'taskcred_broken') {
          throw new Error('task_credential_encryption_failed');
        }
        return {
          credentialRef: input.credentialRef,
          ownerWebId: input.ownerWebId,
          issuer: 'https://pod.example/',
          clientId: 'healthy-client',
          clientSecret: 'healthy-secret',
          version: 2,
        };
      }),
    };

    const service = new TaskAuthBindingService<Context>({
      repository: repository(undefined),
      taskCredentialStore: mockStore,
    });

    const contexts = await service.listActiveContexts();
    expect(contexts).toHaveLength(1);
    expect(contexts[0]).toMatchObject({
      userId: OWNER,
      taskCredential: { credentialRef: 'taskcred_healthy', version: 2 },
      auth: {
        type: 'solid',
        webId: OWNER,
        clientId: 'healthy-client',
        clientSecret: 'healthy-secret',
        taskCredential: { credentialRef: 'taskcred_healthy', version: 2 },
      },
    });
    expect(mockStore.lease).toHaveBeenCalledWith(expect.objectContaining({
      credentialRef: 'taskcred_healthy',
      recordUsage: false,
    }));
  });

  it('scopes contexts via podBaseUrlResolver for single-Pod and multi-Pod owners and fails closed on empty bindings or resolver errors', async () => {
    const now = new Date('2026-06-01T00:00:00Z');
    const SINGLE_OWNER = 'https://pod.example/single/profile/card#me';
    const MULTI_OWNER = 'https://pod.example/multi/profile/card#me';
    const EMPTY_OWNER = 'https://pod.example/empty/profile/card#me';
    const BROKEN_OWNER = 'https://pod.example/broken/profile/card#me';

    const mockStore: TaskCredentialStoreLike = {
      listActive: vi.fn(async () => [
        {
          credentialRef: 'taskcred_single',
          ownerWebId: SINGLE_OWNER,
          issuer: 'https://pod.example/',
          clientId: 'single-client',
          version: 1,
          status: 'active' as const,
          createdAt: now,
        },
        {
          credentialRef: 'taskcred_multi',
          ownerWebId: MULTI_OWNER,
          issuer: 'https://pod.example/',
          clientId: 'multi-client',
          version: 2,
          status: 'active' as const,
          createdAt: now,
        },
        {
          credentialRef: 'taskcred_empty',
          ownerWebId: EMPTY_OWNER,
          issuer: 'https://pod.example/',
          clientId: 'empty-client',
          version: 1,
          status: 'active' as const,
          createdAt: now,
        },
        {
          credentialRef: 'taskcred_broken',
          ownerWebId: BROKEN_OWNER,
          issuer: 'https://pod.example/',
          clientId: 'broken-client',
          version: 1,
          status: 'active' as const,
          createdAt: now,
        },
      ]),
      lease: vi.fn(async (input) => ({
        credentialRef: input.credentialRef,
        ownerWebId: input.ownerWebId,
        issuer: 'https://pod.example/',
        clientId: `${input.credentialRef}-client`,
        clientSecret: `${input.credentialRef}-secret`,
        version: input.version ?? 1,
      })),
    };

    const podBaseUrlResolver = Object.assign(
      vi.fn(async () => undefined),
      {
        ownedPodUrls: vi.fn(async (webId: string) => {
          if (webId === SINGLE_OWNER) {
            return ['https://pods.example/single/'];
          }
          if (webId === MULTI_OWNER) {
            return ['https://pods.example/multi-a/', 'https://pods.example/multi-b/'];
          }
          if (webId === EMPTY_OWNER) {
            return [];
          }
          if (webId === BROKEN_OWNER) {
            throw new Error('pod lookup db unavailable');
          }
          return [];
        }),
      },
    );

    const service = new TaskAuthBindingService<Context>({
      repository: repository(undefined),
      podBaseUrlResolver,
      taskCredentialStore: mockStore,
    });

    const contexts = await service.listActiveContexts();

    // Single-Pod -> 1 scoped context; Multi-Pod -> 2 scoped contexts; Empty & Broken -> 0 contexts (fail-closed!).
    expect(contexts).toHaveLength(3);
    expect(contexts[0]).toMatchObject({
      userId: SINGLE_OWNER,
      taskCredential: { credentialRef: 'taskcred_single', version: 1 },
      auth: {
        type: 'solid',
        webId: SINGLE_OWNER,
        authorizedPodUrl: 'https://pods.example/single/',
        taskCredential: { credentialRef: 'taskcred_single', version: 1 },
      },
    });
    expect(contexts[1]).toMatchObject({
      userId: MULTI_OWNER,
      taskCredential: { credentialRef: 'taskcred_multi', version: 2 },
      auth: {
        type: 'solid',
        webId: MULTI_OWNER,
        authorizedPodUrl: 'https://pods.example/multi-a/',
        taskCredential: { credentialRef: 'taskcred_multi', version: 2 },
      },
    });
    expect(contexts[2]).toMatchObject({
      userId: MULTI_OWNER,
      taskCredential: { credentialRef: 'taskcred_multi', version: 2 },
      auth: {
        type: 'solid',
        webId: MULTI_OWNER,
        authorizedPodUrl: 'https://pods.example/multi-b/',
        taskCredential: { credentialRef: 'taskcred_multi', version: 2 },
      },
    });
    expect(contexts.some((c) => c.userId === EMPTY_OWNER || c.userId === BROKEN_OWNER)).toBe(false);
    // Neither empty nor broken owners were even leased!
    expect(mockStore.lease).toHaveBeenCalledTimes(2);
  });
});
