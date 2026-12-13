import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OwnerPodAccess,
  POD_INTERFACE_KEY_MISSING,
  POD_INTERFACE_KEY_REJECTED,
  podAccessError,
} from '../../../src/api/ai-gateway/pod/OwnerPodAccess';
import { isCallerOwnPodBearer } from '../../../src/api/ai-gateway/auth/CallerPodAccess';
import { PodConnectedCredentialRepository } from '../../../src/api/ai-gateway/connect';
import { PodModelSelectionRepository } from '../../../src/api/ai-gateway/models/PodModelSelectionRepository';
import type { PodInterfaceCredential } from '../../../src/api/ai-gateway/pod/PodInterfaceKeyStore';
import type { SolidAuthContext } from '../../../src/api/auth/AuthContext';
import { createTestSolidSessions } from '../../helpers/solidSessions';
import type { TaskCredentialSource } from '../../../src/api/ai-gateway/pod/OwnerPodAccess';

const OWNER = 'https://pod.example/alice/profile/card#me';
const OTHER_OWNER = 'https://pod.example/bob/profile/card#me';
const TOKEN_ENDPOINT = 'https://pod.example/.oidc/token';
const POD_RESOURCE = 'https://pod.example/alice/settings/providers/';
const CALLER_KEY: PodInterfaceCredential = { clientId: 'caller-client', clientSecret: 'caller-secret' };

interface TokenRequest {
  url: string;
  authorization: string | null;
  dpop: string | null;
  headers: Headers;
  body: string;
}

interface PodRequest {
  url: string;
  authorization: string | null;
  dpop: string | null;
  headers: Headers;
}

function dpopPayload(proof: string): { htu: string; htm: string } {
  const encoded = proof.split('.')[1] ?? '';
  return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as { htu: string; htm: string };
}

/** A real fetch reports the URL it ended up at; DPoP replay logic depends on it. */
function withUrl(response: Response, url: string): Response {
  Object.defineProperty(response, 'url', { value: url, configurable: true });
  return response;
}

function createHarness(options: {
  tokenResponse?: () => Response;
  podResponse?: () => Response | Promise<Response>;
  now?: () => number;
  route?: { canonicalBaseUrl: string; localBaseUrl: string };
  taskCredentials?: TaskCredentialSource;
} = {}) {
  const tokenRequests: TokenRequest[] = [];
  const podRequests: PodRequest[] = [];
  const tokenResponse = options.tokenResponse ?? (() => Response.json({
    access_token: 'access-token-1',
    token_type: 'DPoP',
    expires_in: 300,
  }));
  const podResponse = options.podResponse ?? (() => new Response('ok', { status: 200 }));
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (url === TOKEN_ENDPOINT) {
      tokenRequests.push({
        url,
        authorization: headers.get('authorization'),
        dpop: headers.get('dpop'),
        headers,
        body: String(init?.body ?? ''),
      });
      return withUrl(tokenResponse(), url);
    }
    podRequests.push({
      url,
      authorization: headers.get('authorization'),
      dpop: headers.get('dpop'),
      headers,
    });
    return withUrl(await podResponse(), url);
  }) as unknown as typeof fetch;

  const access = new OwnerPodAccess({
    ...(options.taskCredentials ? { taskCredentials: options.taskCredentials } : {}),
    sessions: createTestSolidSessions({
      tokenEndpoint: TOKEN_ENDPOINT,
      publicBaseUrl: 'https://pod.example',
      fetch: fetchImpl,
      now: options.now,
    }),
    ...(options.route ? { route: options.route } : {}),
    fetch: fetchImpl,
  });
  return { access, fetchImpl, tokenRequests, podRequests };
}

function callerAuth(overrides: Partial<SolidAuthContext> = {}): SolidAuthContext {
  return {
    type: 'solid',
    webId: OWNER,
    viaApiKey: true,
    clientId: CALLER_KEY.clientId,
    clientSecret: CALLER_KEY.clientSecret,
    ...overrides,
  };
}

describe('OwnerPodAccess', () => {
  const savedEnv = { CSS_BASE_URL: process.env.CSS_BASE_URL, XPOD_MAIN_PORT: process.env.XPOD_MAIN_PORT };

  beforeEach(() => {
    // The local route only applies when a canonical URL and gateway port are configured; these
    // tests address the Pod directly and must not pick up an ambient route.
    delete process.env.CSS_BASE_URL;
    delete process.env.XPOD_MAIN_PORT;
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it('exchanges the caller\'s own interface key and sends a DPoP-bound request to the Pod', async () => {
    const { access, tokenRequests, podRequests } = createHarness();

    const podFetch = await access.getPodFetch(OWNER, { auth: callerAuth() });
    expect(podFetch).toBeTypeOf('function');
    const response = await podFetch!(POD_RESOURCE);

    expect(response.status).toBe(200);
    expect(tokenRequests).toHaveLength(1);
    expect(tokenRequests[0].url).toBe(TOKEN_ENDPOINT);
    expect(tokenRequests[0].authorization).toBe(
      `Basic ${Buffer.from('caller-client:caller-secret', 'utf8').toString('base64')}`,
    );
    expect(tokenRequests[0].body).toContain('grant_type=client_credentials');
    expect(dpopPayload(tokenRequests[0].dpop!).htu).toBe(TOKEN_ENDPOINT);
    expect(dpopPayload(tokenRequests[0].dpop!).htm).toBe('POST');

    expect(podRequests).toHaveLength(1);
    expect(podRequests[0].url).toBe(POD_RESOURCE);
    expect(podRequests[0].authorization).toBe('DPoP access-token-1');
    const proof = dpopPayload(podRequests[0].dpop!);
    // The proof stays bound to the URL the caller named, not to whatever transport carried it.
    expect(proof.htu).toBe(POD_RESOURCE);
    expect(proof.htm).toBe('GET');
  });

  it('reuses the exchanged token instead of asking for a new one per request', async () => {
    const { access, tokenRequests } = createHarness();

    const podFetch = await access.getPodFetch(OWNER, { auth: callerAuth() });
    await podFetch!(POD_RESOURCE);
    await podFetch!(`${POD_RESOURCE}?query=SELECT`);
    await access.getPodFetch(OWNER, { auth: callerAuth() });

    expect(tokenRequests).toHaveLength(1);
  });

  it('borrows no deployment key when the caller brought none', async () => {
    const { access, tokenRequests, fetchImpl } = createHarness();

    // A deployment-held key would make "this request was authorized" indistinguishable from
    // "somebody registered once", so the call fails instead.
    await expect(access.getPodFetch(OWNER)).resolves.toBeUndefined();
    expect(tokenRequests).toHaveLength(0);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reports a missing key instead of inventing access when nothing is on file', async () => {
    const { access, fetchImpl } = createHarness();

    await expect(access.getPodFetch(OWNER)).resolves.toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
    // A browser session explains why its own proof was not enough; a bearer session simply has
    // no Pod credential. Both are fixed by granting the interface key.
    expect(podAccessError(OWNER, callerAuth({ viaApiKey: false, tokenType: 'DPoP', dpopProof: 'proof' })))
      .toBe('caller_dpop_replay_unsupported');
    expect(podAccessError(OWNER, callerAuth({ viaApiKey: false, tokenType: 'Bearer', accessToken: 't' })))
      .toBe(POD_INTERFACE_KEY_MISSING);
  });

  it('never borrows another owner\'s key for a mismatched caller', async () => {
    const { access, tokenRequests } = createHarness();

    await expect(access.getPodFetch(OWNER, { auth: callerAuth({ webId: OTHER_OWNER }) }))
      .resolves.toBeUndefined();
    expect(tokenRequests).toHaveLength(0);
    expect(podAccessError(OWNER, callerAuth({ webId: OTHER_OWNER }))).toBe('caller_owner_mismatch');
    expect(podAccessError(OWNER, undefined)).toBe('caller_pod_access_unavailable');
  });

  it('fails loudly when the issuer refuses the credential', async () => {
    const { access } = createHarness({
      taskCredentials: {
        activeFor: async () => ({ clientId: 'task-client', clientSecret: 'task-secret', credentialRef: 'taskcred_1', version: 1 }),
        forRef: async () => ({ clientId: 'task-client', clientSecret: 'task-secret', credentialRef: 'taskcred_1', version: 1 }),
      },
      tokenResponse: () => new Response('invalid_client', { status: 401 }),
    });

    await expect(access.getPodFetch(OWNER, { taskCredential: { ownerGrant: true } }))
      .rejects.toThrow(`${POD_INTERFACE_KEY_REJECTED}:401`);
  });

  it('does not make a DPoP proof for a credential the Pod answers with a Bearer token', async () => {
    const { access, podRequests } = createHarness({
      taskCredentials: {
        activeFor: async () => ({ clientId: 'task-client', clientSecret: 'task-secret', credentialRef: 'taskcred_1', version: 1 }),
        forRef: async () => ({ clientId: 'task-client', clientSecret: 'task-secret', credentialRef: 'taskcred_1', version: 1 }),
      },
      tokenResponse: () => Response.json({ access_token: 'bearer-token', token_type: 'Bearer', expires_in: 300 }),
    });

    const podFetch = await access.getPodFetch(OWNER, { taskCredential: { ownerGrant: true } });
    await podFetch!(POD_RESOURCE);

    expect(podRequests[0].authorization).toBe('Bearer bearer-token');
    expect(podRequests[0].dpop).toBeNull();
  });

  it('re-exchanges the credential after the Pod stops accepting the token', async () => {
    let tokenCount = 0;
    const source = {
      activeFor: async () => ({ clientId: 'task-client', clientSecret: 'task-secret', credentialRef: 'taskcred_1', version: 1 }),
      forRef: async () => ({ clientId: 'task-client', clientSecret: 'task-secret', credentialRef: 'taskcred_1', version: 1 }),
    };
    const { access, tokenRequests } = createHarness({
      taskCredentials: source,
      tokenResponse: () => {
        tokenCount += 1;
        return Response.json({ access_token: `access-token-${tokenCount}`, token_type: 'DPoP', expires_in: 300 });
      },
      podResponse: () => new Response('expired', { status: 401 }),
    });

    const podFetch = await access.getPodFetch(OWNER, { taskCredential: { ownerGrant: true } });
    expect((await podFetch!(POD_RESOURCE)).status).toBe(401);
    const nextFetch = await access.getPodFetch(OWNER, { taskCredential: { ownerGrant: true } });
    expect((await nextFetch!(POD_RESOURCE)).status).toBe(401);

    expect(tokenRequests).toHaveLength(2);
  });

  it('forwards a caller credential that is already reusable as a bearer token', async () => {
    const { access, tokenRequests, podRequests } = createHarness();

    const podFetch = await access.getPodFetch(OWNER, {
      auth: callerAuth({
        clientId: undefined,
        clientSecret: undefined,
        accessToken: 'session-token',
        tokenType: 'Bearer',
      }),
    });
    expect(podFetch).toBeTypeOf('function');
    await podFetch!(POD_RESOURCE);

    expect(tokenRequests).toHaveLength(0);
    expect(podRequests[0].authorization).toBe('Bearer session-token');
  });

  it('treats a different fragment on the same document as a different owner', async () => {
    const sameDocument = 'https://pod.example/alice/profile/card#alice';
    const { access, podRequests } = createHarness({
      // The issuer bound the token to #alice, but the caller asked for #me on the same document.
      tokenResponse: () => Response.json({
        access_token: 'access-token-1',
        token_type: 'DPoP',
        expires_in: 300,
        webid: sameDocument,
      }),
    });

    const podFetch = access.getPodFetch(OWNER, { auth: callerAuth() });
    await expect(podFetch).rejects.toThrow(`${POD_INTERFACE_KEY_REJECTED}:invalid_response`);
    expect(podRequests).toHaveLength(0);
  });

  it('rejects a fragmentless token document for the #me principal it must name exactly', async () => {
    const fragmentless = 'https://pod.example/alice/profile/card';
    const { access, podRequests } = createHarness({
      // Identity is the exact URI: a fragmentless document is not the #me principal.
      tokenResponse: () => Response.json({
        access_token: 'access-token-1',
        token_type: 'DPoP',
        expires_in: 300,
        webid: fragmentless,
      }),
    });

    const podFetch = access.getPodFetch(OWNER, { auth: callerAuth() });
    await expect(podFetch).rejects.toThrow(`${POD_INTERFACE_KEY_REJECTED}:invalid_response`);
    expect(podRequests).toHaveLength(0);
  });
});

describe('OwnerPodAccess task credentials', () => {
  const TASK_KEY: PodInterfaceCredential = { clientId: 'task-client', clientSecret: 'task-secret' };

  it('uses the owner\'s task-layer grant for background work', async () => {
    const { access, tokenRequests, podRequests } = createHarness({
      taskCredentials: {
        activeFor: async () => ({ ...TASK_KEY, credentialRef: 'taskcred_1', version: 3 }),
        forRef: async () => ({ ...TASK_KEY, credentialRef: 'taskcred_1', version: 3 }),
      },
    });

    const podFetch = await access.getPodFetch(OWNER, { taskCredential: { ownerGrant: true } });
    expect(podFetch).toBeTypeOf('function');
    await podFetch!(POD_RESOURCE);

    expect(tokenRequests).toHaveLength(1);
    expect(tokenRequests[0].authorization).toBe(
      `Basic ${Buffer.from('task-client:task-secret', 'utf8').toString('base64')}`,
    );
    expect(podRequests[0].authorization).toBe('DPoP access-token-1');
  });

  it('never falls back to the stored key when the task grant is unusable', async () => {
    const { access, tokenRequests, fetchImpl } = createHarness({
      taskCredentials: { activeFor: async () => undefined, forRef: async () => undefined },
    });

    await expect(access.getPodFetch(OWNER, { taskCredential: { ownerGrant: true } })).resolves.toBeUndefined();
    expect(tokenRequests).toHaveLength(0);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('resolves a named grant at its frozen version', async () => {
    const seen: Array<{ credentialRef: string; ownerWebId: string; version?: number }> = [];
    const { access, tokenRequests } = createHarness({
      taskCredentials: {
        activeFor: async () => undefined,
        forRef: async (input) => {
          seen.push(input);
          return input.version === 4 ? { ...TASK_KEY, credentialRef: input.credentialRef, version: 4 } : undefined;
        },
      },
    });

    await expect(access.getPodFetch(OWNER, {
      taskCredential: { credentialRef: 'taskcred_9', version: 4 },
    })).resolves.toBeTypeOf('function');
    await expect(access.getPodFetch(OWNER, {
      taskCredential: { credentialRef: 'taskcred_9', version: 2 },
    })).resolves.toBeUndefined();

    expect(seen).toEqual([
      { credentialRef: 'taskcred_9', ownerWebId: OWNER, version: 4 },
      { credentialRef: 'taskcred_9', ownerWebId: OWNER, version: 2 },
    ]);
    expect(tokenRequests).toHaveLength(1);
  });

  it('cannot use a task credential for another owner', async () => {
    const { access, tokenRequests } = createHarness({
      taskCredentials: {
        activeFor: async () => ({ ...TASK_KEY, credentialRef: 'taskcred_1', version: 1 }),
        forRef: async () => ({ ...TASK_KEY, credentialRef: 'taskcred_1', version: 1 }),
      },
    });

    await expect(access.getPodFetch(OWNER, { auth: callerAuth({ webId: OTHER_OWNER }), taskCredential: { ownerGrant: true } }))
      .resolves.toBeUndefined();
    expect(tokenRequests).toHaveLength(0);
  });

  it('reports no task credential when the deployment wired none', async () => {
    const { access, tokenRequests } = createHarness();

    await expect(access.getPodFetch(OWNER, { taskCredential: { ownerGrant: true } })).resolves.toBeUndefined();
    expect(tokenRequests).toHaveLength(0);
  });

  it('resolves internalInvocation auth bound to taskCredential via forRef and immediately rejects after revocation or rotation', async () => {
    let activeVersion: number | undefined = 3;
    const forRef = vi.fn(async (input: { credentialRef: string; ownerWebId: string; version?: number }) => {
      if (input.ownerWebId !== OWNER || input.credentialRef !== 'taskcred_inv_1') {
        return undefined;
      }
      if (activeVersion === undefined || (input.version !== undefined && input.version !== activeVersion)) {
        return undefined;
      }
      return { ...TASK_KEY, credentialRef: input.credentialRef, version: activeVersion };
    });
    const activeFor = vi.fn(async () => undefined);
    const { access, tokenRequests, podRequests } = createHarness({
      taskCredentials: { activeFor, forRef },
    });

    const invocationAuth: SolidAuthContext = {
      type: 'solid',
      webId: OWNER,
      accountId: OWNER,
      viaGatewayApiKey: true,
      internalInvocation: true,
      scopes: ['models:read', 'inference:write'],
      tokenType: 'Bearer',
      accessToken: 'should-never-be-replayed-as-pod-bearer',
      taskCredential: { credentialRef: 'taskcred_inv_1', version: 3 },
    };

    // CallerPodAccess must remain strictly closed for internalInvocation even with taskCredential.
    expect(isCallerOwnPodBearer(OWNER, invocationAuth)).toBe(false);

    const podFetch = await access.getPodFetch(OWNER, { auth: invocationAuth });
    expect(podFetch).toBeTypeOf('function');
    await podFetch!(POD_RESOURCE);
    expect(tokenRequests).toHaveLength(1);
    expect(podRequests[0].authorization).toBe('DPoP access-token-1');
    expect(forRef).toHaveBeenCalledWith({ credentialRef: 'taskcred_inv_1', ownerWebId: OWNER, version: 3 });

    // Rotation bumps version from 3 -> 4: old token immediately fails both new and held fetches.
    activeVersion = 4;
    await expect(access.getPodFetch(OWNER, { auth: invocationAuth })).resolves.toBeUndefined();
    await expect(podFetch!(POD_RESOURCE)).rejects.toThrow(POD_INTERFACE_KEY_REJECTED);

    // Revocation also immediately fails.
    activeVersion = undefined;
    await expect(access.getPodFetch(OWNER, {
      auth: { ...invocationAuth, taskCredential: { credentialRef: 'taskcred_inv_1', version: 4 } },
    })).resolves.toBeUndefined();
    expect(activeFor).not.toHaveBeenCalled();
  });

  it('strictly rejects internalInvocation without taskCredential or with mismatched owner or empty taskCredential', async () => {
    const forRef = vi.fn(async () => ({ ...TASK_KEY, credentialRef: 'taskcred_inv_1', version: 1 }));
    const activeFor = vi.fn(async () => ({ ...TASK_KEY, credentialRef: 'taskcred_inv_1', version: 1 }));
    const { access, tokenRequests } = createHarness({
      taskCredentials: { activeFor, forRef },
    });

    // No taskCredential on internalInvocation -> strictly rejected even if bearer or client credentials are present.
    await expect(access.getPodFetch(OWNER, {
      auth: {
        type: 'solid',
        webId: OWNER,
        viaGatewayApiKey: true,
        internalInvocation: true,
        viaApiKey: true,
        clientId: CALLER_KEY.clientId,
        clientSecret: CALLER_KEY.clientSecret,
        accessToken: 'inv-token',
        tokenType: 'Bearer',
      },
    })).resolves.toBeUndefined();

    // Mismatched owner on internalInvocation with taskCredential -> strictly rejected.
    await expect(access.getPodFetch(OWNER, {
      auth: {
        type: 'solid',
        webId: OTHER_OWNER,
        viaGatewayApiKey: true,
        internalInvocation: true,
        taskCredential: { credentialRef: 'taskcred_inv_1', version: 1 },
      },
    })).resolves.toBeUndefined();

    // Empty taskCredential object -> must not fall back to activeFor.
    await expect(access.getPodFetch(OWNER, {
      auth: {
        type: 'solid',
        webId: OWNER,
        viaGatewayApiKey: true,
        internalInvocation: true,
        taskCredential: {},
      },
    })).resolves.toBeUndefined();

    // Non-gateway internalInvocation principal (missing viaGatewayApiKey: true) -> strictly rejected.
    await expect(access.getPodFetch(OWNER, {
      auth: {
        type: 'solid',
        webId: OWNER,
        internalInvocation: true,
        taskCredential: { credentialRef: 'taskcred_inv_1', version: 1 },
      },
    })).resolves.toBeUndefined();

    expect(forRef).not.toHaveBeenCalled();
    expect(activeFor).not.toHaveBeenCalled();
    expect(tokenRequests).toHaveLength(0);
  });

  it('threads taskCredential from internalInvocation auth through PodConnectedCredentialRepository and PodModelSelectionRepository', async () => {
    let active = true;
    const forRef = vi.fn(async (input: { credentialRef: string; ownerWebId: string; version?: number }) => {
      if (!active || input.ownerWebId !== OWNER || input.credentialRef !== 'taskcred_repo_1' || input.version !== 2) {
        return undefined;
      }
      return { ...TASK_KEY, credentialRef: input.credentialRef, version: 2 };
    });
    const { access } = createHarness({
      taskCredentials: { activeFor: async () => undefined, forRef },
    });
    const getPodFetchSpy = vi.spyOn(access, 'getPodFetch');
    const credentialRepo = new PodConnectedCredentialRepository({
      podAccess: access,
      dbFactory: async () => ({
        select: () => ({ from: () => ({ where: () => ({ execute: async () => [] }) }) }),
        findById: async () => null,
        insert: () => ({ values: () => ({ execute: async () => [] }) }),
        updateById: async () => null,
        update: () => ({ set: () => ({ where: () => ({ returning: () => ({ execute: async () => [] }) }) }) }),
      }),
    });
    const modelRepo = new PodModelSelectionRepository({
      podAccess: access,
      providerIds: ['openai'],
      dbFactory: async () => ({
        select: () => ({ from: () => ({ where: () => ({ execute: async () => [] }), execute: async () => [] }) }),
        findById: async () => null,
        insert: () => ({ values: () => ({ execute: async () => [] }) }),
        updateById: async () => null,
        deleteById: async () => true,
      }),
    });

    const boundAuth: SolidAuthContext = {
      type: 'solid',
      webId: OWNER,
      viaGatewayApiKey: true,
      internalInvocation: true,
      scopes: ['models:read', 'inference:write'],
      tokenType: 'Bearer',
      taskCredential: { credentialRef: 'taskcred_repo_1', version: 2 },
    };

    await expect(credentialRepo.listCredentials({ webId: OWNER, deployment: 'local', auth: boundAuth })).resolves.toEqual([]);
    await expect(modelRepo.listActiveSelections({ webId: OWNER, auth: boundAuth })).resolves.toEqual([]);
    expect(getPodFetchSpy).toHaveBeenCalledWith(OWNER, expect.objectContaining({
      auth: boundAuth,
      taskCredential: { credentialRef: 'taskcred_repo_1', version: 2 },
    }));

    active = false;
    await expect(credentialRepo.listCredentials({ webId: OWNER, deployment: 'local', auth: boundAuth }))
      .rejects.toThrow(POD_INTERFACE_KEY_MISSING);
    await expect(modelRepo.listActiveSelections({ webId: OWNER, auth: boundAuth }))
      .rejects.toThrow(POD_INTERFACE_KEY_MISSING);

    const unboundAuth: SolidAuthContext = {
      type: 'solid',
      webId: OWNER,
      viaGatewayApiKey: true,
      internalInvocation: true,
      scopes: ['models:read', 'inference:write'],
      tokenType: 'Bearer',
    };
    await expect(credentialRepo.listCredentials({ webId: OWNER, deployment: 'local', auth: unboundAuth }))
      .rejects.toThrow(POD_INTERFACE_KEY_MISSING);
    await expect(modelRepo.listActiveSelections({ webId: OWNER, auth: unboundAuth }))
      .rejects.toThrow(POD_INTERFACE_KEY_MISSING);
  });
});


describe('OwnerPodAccess held fetch lifecycle', () => {
  it('renews the original credential before expiry on the same held fetch', async () => {
    let now = 1_000_000;
    let exchanged = 0;
    const { access, tokenRequests, podRequests } = createHarness({
      now: () => now,
      tokenResponse: () => Response.json({ access_token: `token-${++exchanged}`, token_type: 'DPoP', expires_in: 60 }),
    });
    const held = (await access.getPodFetch(OWNER, { auth: callerAuth() }))!;
    await held(POD_RESOURCE);
    now += 45_000;
    await Promise.all(Array.from({ length: 10 }, () => held(POD_RESOURCE)));
    expect(tokenRequests).toHaveLength(2);
    expect(podRequests[0].authorization).toBe('DPoP token-1');
    expect(podRequests.slice(1).every((request) => request.authorization === 'DPoP token-2')).toBe(true);
  });

  it('returns a write rejection without replay and re-exchanges only on the next call', async () => {
    const { access, tokenRequests, podRequests } = createHarness({ podResponse: () => new Response('revoked', { status: 401 }) });
    const held = (await access.getPodFetch(OWNER, { auth: callerAuth() }))!;
    expect((await held(POD_RESOURCE, { method: 'POST', body: 'write once' })).status).toBe(401);
    expect(podRequests).toHaveLength(1);
    expect(tokenRequests).toHaveLength(1);
    await held(POD_RESOURCE);
    expect(tokenRequests).toHaveLength(2);
    expect(podRequests).toHaveLength(2);
  });

  it('refuses an exchanged identity that is different from the owner', async () => {
    const { access, podRequests } = createHarness({ tokenResponse: () => Response.json({
      access_token: 'wrong-owner-token', token_type: 'DPoP', expires_in: 300, webid: OTHER_OWNER,
    }) });
    await expect(access.getPodFetch(OWNER, { auth: callerAuth() })).rejects.toThrow(POD_INTERFACE_KEY_REJECTED);
    expect(podRequests).toHaveLength(0);
  });

  it('rechecks the original grant and version and never borrows a replacement grant', async () => {
    let revoked = false;
    const original = { ...CALLER_KEY, credentialRef: 'taskcred_original', version: 3 };
    const forRef = vi.fn(async () => revoked ? undefined : original);
    const activeFor = vi.fn(async () => original);
    const { access, podRequests } = createHarness({ taskCredentials: { activeFor, forRef } });
    const held = (await access.getPodFetch(OWNER, { taskCredential: { ownerGrant: true } }))!;
    await held(POD_RESOURCE);
    revoked = true;
    await expect(held(POD_RESOURCE)).rejects.toThrow(POD_INTERFACE_KEY_REJECTED);
    expect(forRef).toHaveBeenCalledWith({ credentialRef: original.credentialRef, ownerWebId: OWNER, version: 3 });
    expect(activeFor).toHaveBeenCalledOnce();
    expect(podRequests).toHaveLength(1);
  });
});


describe('OwnerPodAccess concurrent wire rejection', () => {
  it('does not let a late old 401 evict the renewed session or replay either request', async () => {
    let now = 1_000_000;
    let exchanged = 0;
    let rejectOld: (response: Response) => void = () => {};
    let markOldDispatched: () => void = () => {};
    const oldDispatched = new Promise<void>((resolve) => { markOldDispatched = resolve; });
    let dispatched = 0;
    const { access, tokenRequests, podRequests } = createHarness({
      now: () => now,
      tokenResponse: () => Response.json({ access_token: `token-${++exchanged}`, token_type: 'DPoP', expires_in: 60 }),
      podResponse: () => {
        if (++dispatched !== 1) return new Response('new session', { status: 200 });
        markOldDispatched();
        return new Promise<Response>((resolve) => { rejectOld = resolve; });
      },
    });
    const held = (await access.getPodFetch(OWNER, { auth: callerAuth() }))!;
    const old = held(POD_RESOURCE, { method: 'POST', body: 'old write once' });
    await oldDispatched;
    now += 45_000;
    expect((await held(POD_RESOURCE)).status).toBe(200);
    rejectOld(new Response('old rejection', { status: 401 }));
    expect((await old).status).toBe(401);
    expect((await held(POD_RESOURCE)).status).toBe(200);
    expect(tokenRequests).toHaveLength(2);
    expect(podRequests).toHaveLength(3);
    expect(podRequests.map(request => request.authorization)).toEqual(['DPoP token-1', 'DPoP token-2', 'DPoP token-2']);
  });
});
