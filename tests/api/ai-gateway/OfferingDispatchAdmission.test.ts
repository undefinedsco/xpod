import { describe, expect, it, vi } from 'vitest';

import {
  OFFERING_DISPATCH_DECLARATIONS,
  evaluateOfferingDispatch,
  offeringDispatchDeclaration,
  offeringDispatchFor,
  type OfferingDispatchDeclaration,
} from '../../../src/api/ai-gateway/providers/OfferingAuthorization';
import { createDefaultProviderRegistry } from '../../../src/api/ai-gateway/providers/ProviderRegistry';
import { InMemorySessionAffinityStore } from '../../../src/api/ai-gateway/routing/InMemorySessionAffinityStore';
import { ModelRouter, type DispatchEvidenceProvider } from '../../../src/api/ai-gateway/routing/ModelRouter';
import type { AuthContext } from '../../../src/api/auth/AuthContext';
import { localExecutionProofInput } from '../../../src/api/ai-gateway/auth/LocalExecutionProof';
import { AiGatewayService, type GatewayCredentialStore, type StoredGatewayCredential, type TaskExecutionGrantVerifier } from '../../../src/api/ai-gateway/AiGatewayService';
import { ProviderRuntimeRegistry } from '../../../src/api/ai-gateway/providers/ProviderRuntimeRegistry';
import { ProviderHttpTransport } from '../../../src/api/service/provider-http-transport';
import type { CredentialVault } from '../../../src/api/ai-gateway/credentials/CredentialVault';

const WEB_ID = 'https://id.example/alice/profile/card#me';
const GO_OFFERING = 'opencode-go';
const MODEL = 'fixture-model';

const candidates = () => [{
  provider: 'custom',
  authMode: 'apiKey' as const,
  id: 'fixture-go',
  credentialIri: 'https://pod.example/settings/credentials.ttl#fixture-go',
  enabled: true,
  health: 'healthy' as const,
  models: [MODEL],
  metadata: { offeringId: GO_OFFERING },
}];

const genericAuth: AuthContext = {
  type: 'solid', webId: WEB_ID, scopes: ['models:read', 'inference:write'],
};
const bearerOnly: AuthContext = {
  type: 'solid', webId: WEB_ID, accessToken: 'caller-pod-token', tokenType: 'Bearer',
};
const clientCredentialAuth: AuthContext = {
  type: 'solid', webId: WEB_ID, viaApiKey: true, requestedPodUrl: 'https://pod.example/alice/',
  clientId: 'task-client', clientSecret: 'task-secret',
  localExecutionProof: 'fixture-proof', localExecutionSession: 'fixture-local-session',
};

function routerWith(options: {
  deployment?: 'local' | 'cloud';
  auth?: AuthContext;
  dispatchEvidence?: DispatchEvidenceProvider;
} = {}) {
  const deployment = options.deployment ?? 'local';
  const registry = createDefaultProviderRegistry();
  return new ModelRouter({
    registry,
    affinityStore: new InMemorySessionAffinityStore({ secret: 'synthetic-affinity-key-long-enough' }),
    credentials: async () => candidates(),
    ...(options.dispatchEvidence ? { dispatchEvidence: options.dispatchEvidence } : {}),
  });
}

async function selects(router: ModelRouter, auth: AuthContext, deployment: 'local' | 'cloud' = 'local') {
  try {
    const route = await router.route({ webId: WEB_ID, deployment, model: `custom/${MODEL}`, auth });
    return route.credential.id === 'fixture-go';
  } catch (error) {
    return (error as { code?: string }).code ?? 'error';
  }
}

describe('program-side dispatch declaration', () => {
  it('declares exactly one requirement, local-only, with a truthful program identity', () => {
    expect(OFFERING_DISPATCH_DECLARATIONS).toHaveLength(1);
    expect(offeringDispatchDeclaration('custom', GO_OFFERING)).toMatchObject({
      deployments: ['local'],
      requiresServerExecutionGrant: true,
      upstreamIdentity: { client: 'Xpod' },
    });
    // Ordinary offerings declare nothing, so their behaviour is untouched.
    for (const offeringId of ['openai-compatible', 'anthropic-compatible', undefined]) {
      expect(offeringDispatchDeclaration('custom', offeringId)).toBeUndefined();
      expect(offeringDispatchFor({ provider: 'custom', offeringId, deployment: 'local' })).toBeUndefined();
    }
  });

  it('refuses an offering on a deployment it was never declared for, even with a grant', () => {
    const declaration = offeringDispatchDeclaration('custom', GO_OFFERING) as OfferingDispatchDeclaration;
    expect(evaluateOfferingDispatch(declaration, { deployment: 'cloud' })).toMatchObject({
      status: 'blocked', code: 'deployment_unavailable',
    });
    expect(evaluateOfferingDispatch(declaration, {
      deployment: 'cloud', evidence: { serverExecutionGrant: true },
    })).toMatchObject({ status: 'blocked', code: 'deployment_unavailable' });
    expect(evaluateOfferingDispatch(declaration, { deployment: 'local' })).toMatchObject({
      status: 'blocked', code: 'execution_grant_unverified',
    });
    expect(evaluateOfferingDispatch(declaration, {
      deployment: 'local', evidence: { serverExecutionGrant: true },
    })).toMatchObject({ status: 'admitted' });
  });

  it('never infers a grant from a caller assertion', () => {
    const declaration = offeringDispatchDeclaration('custom', GO_OFFERING) as OfferingDispatchDeclaration;
    for (const evidence of [undefined, {}, { serverExecutionGrant: false }, { serverExecutionGrant: 'yes' }]) {
      expect(evaluateOfferingDispatch(declaration, {
        deployment: 'local', evidence: evidence as never,
      })).toMatchObject({ status: 'blocked', code: 'execution_grant_unverified' });
    }
  });
});

describe('generic dispatch cannot reach a declared offering', () => {
  it.each(['local', 'cloud'] as const)('refuses a plain authenticated request on %s', async (deployment) => {
    const router = routerWith({ deployment });
    expect(await selects(router, genericAuth, deployment)).toBe('credential_unavailable');
  });

  it('refuses a caller Pod bearer and an unverified stored client credential', async () => {
    expect(await selects(routerWith(), bearerOnly)).toBe('credential_unavailable');
    expect(await selects(routerWith(), clientCredentialAuth)).toBe('credential_unavailable');
  });

  it('reports which requirement failed instead of a generic miss', async () => {
    const router = routerWith();
    await expect(router.route({ webId: WEB_ID, deployment: 'local', model: `custom/${MODEL}`, auth: genericAuth }))
      .rejects.toMatchObject({
        code: 'credential_unavailable',
        details: { offeringId: GO_OFFERING, reason: 'execution_grant_unverified' },
      });
  });

  it('refuses an explicit credential selection just as it refuses automatic selection', async () => {
    const router = routerWith();
    await expect(router.route({
      webId: WEB_ID, deployment: 'local', model: `custom/${MODEL}`, auth: genericAuth,
      explicitCredentialId: 'fixture-go',
    })).rejects.toMatchObject({
      code: 'credential_unavailable',
      details: { reason: 'execution_grant_unverified' },
    });
  });

  it('keeps the deployment reason for an explicit selection even with verified evidence', async () => {
    // Explicit selection must not become a quieter path: the refusal has to name the
    // requirement that failed, and a grant cannot satisfy a deployment rule.
    const router = routerWith({ dispatchEvidence: { verify: async () => true } });
    await expect(router.route({
      webId: WEB_ID, deployment: 'cloud', model: `custom/${MODEL}`, auth: clientCredentialAuth,
      explicitCredentialId: 'fixture-go',
    })).rejects.toMatchObject({
      code: 'credential_unavailable',
      details: { reason: 'deployment_unavailable' },
    });
  });

  it('still lists the model, because listing reads metadata instead of dispatching', async () => {
    // The declaration narrows dispatch, not recognition: hiding the owner's own
    // configured model would misreport what they have, while selection still refuses.
    const router = routerWith();
    expect((await router.listVisibleModels({ webId: WEB_ID, deployment: 'local', auth: genericAuth }))
      .map((model) => model.id)).toContain(MODEL);
    expect(await selects(router, genericAuth)).toBe('credential_unavailable');
  });

  it('admits a verified owned grant, and only through the custom runtime path', async () => {
    const verify = vi.fn(async () => true);
    const router = routerWith({ dispatchEvidence: { verify } });
    expect(await selects(router, clientCredentialAuth)).toBe(true);
    expect(verify).toHaveBeenCalledWith({ webId: WEB_ID, auth: clientCredentialAuth });
  });

  it('treats a throwing or absent evidence provider as no evidence', async () => {
    const throwing = routerWith({
      dispatchEvidence: { verify: async () => { throw new Error('vault unavailable'); } },
    });
    expect(await selects(throwing, clientCredentialAuth)).toBe('credential_unavailable');
  });

  it('leaves undeclared offerings on their existing path', async () => {
    const registry = createDefaultProviderRegistry();
    const router = new ModelRouter({
      registry,
      affinityStore: new InMemorySessionAffinityStore({ secret: 'synthetic-affinity-key-long-enough' }),
      credentials: async () => [{ ...candidates()[0]!, metadata: { offeringId: 'openai-compatible' } }],
    });
    expect(await selects(router, genericAuth)).toBe(true);
  });
});

describe('index workloads never become a Go dispatch path', () => {
  it('keeps the Go offering out of index routing', async () => {
    const registry = createDefaultProviderRegistry();
    const router = new ModelRouter({
      registry,
      affinityStore: new InMemorySessionAffinityStore({ secret: 'synthetic-affinity-key-long-enough' }),
      credentials: async () => candidates(),
      dispatchEvidence: { verify: async () => true },
    });
    // Even with verified evidence the offering declares no index workload.
    expect(await router.routeForIndex({
      webId: WEB_ID, deployment: 'local', provider: 'custom', model: MODEL, auth: clientCredentialAuth,
    })).toBeUndefined();
    expect(registry.requireOffering('custom', GO_OFFERING).workloads ?? []).not.toContain('index');
  });
});

function serviceWith(options: {
  executionGrants?: TaskExecutionGrantVerifier;
  execute?: () => AsyncIterable<never>;
  deployment?: 'local' | 'cloud';
} = {}) {
  const registry = createDefaultProviderRegistry();
  const store = candidates()[0]!;
  const credentials: GatewayCredentialStore = {
    listCredentials: vi.fn(async (): Promise<StoredGatewayCredential[]> => [{
      ...store,
      encryptedSecret: {
        algorithm: 'AES-256-GCM', aadPurpose: 'test', aadVersion: 'v1', ciphertext: 'c',
        nonce: 'n', webId: WEB_ID, credentialIri: store.credentialIri, provider: 'custom',
        dekWrapAlgorithm: 'test', keyId: 'k', wrappedDek: 'w',
      },
      priority: 100,
    }]),
    recordSuccess: vi.fn(async () => {}),
    recordFailure: vi.fn(async () => {}),
  };
  const vault: CredentialVault = {
    seal: vi.fn(),
    rewrap: vi.fn(),
    open: vi.fn(async () => ({ apiKey: 'synthetic-go-key' })),
  };
  const execute = vi.fn((_input: { invocationMetadata?: { userAgent?: string; sessionId?: string } }) =>
    (async function* () {
      yield { type: 'text.delta', text: 'ok' } as never;
    })());
  const runtimes = {
    get: vi.fn(() => ({ execute })),
  } as unknown as ProviderRuntimeRegistry;
  const router = new ModelRouter({
    registry,
    affinityStore: new InMemorySessionAffinityStore({ secret: 'synthetic-affinity-key-long-enough' }),
    credentials: credentials.listCredentials,
    // Production wires one verifier into both routing and dispatch; the test mirrors
    // that so routing cannot be the only gate under examination.
    ...(options.executionGrants ? {
      dispatchEvidence: {
        verify: async ({ webId, auth }) => {
          const proof = localExecutionProofInput(auth, webId);
          return Boolean(proof && await options.executionGrants!.verify(proof));
        },
      },
    } : {}),
  });
  const service = new AiGatewayService({
    deployment: options.deployment ?? 'local',
    registry,
    router,
    credentials,
    vault,
    runtimes,
    ...(options.executionGrants ? { executionGrants: options.executionGrants } : {}),
  });
  return { service, execute, vault };
}

const GO_BODY = { model: `custom/${MODEL}`, messages: [{ role: 'user', content: 'write code' }] };

describe('dispatch admission fails closed before vault, renewal or upstream', () => {
  it('refuses a generic request before the secret is opened or a provider is called', async () => {
    const { service, execute, vault } = serviceWith();
    await expect(service.complete({ auth: genericAuth, protocol: 'chatCompletions', body: GO_BODY }))
      .rejects.toMatchObject({ code: 'credential_unavailable' });
    expect(vault.open).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('never treats a bare bearer or an unverifiable client credential as the grant', async () => {
    const verifier: TaskExecutionGrantVerifier = { verify: vi.fn(async () => undefined) };
    const { service, execute, vault } = serviceWith({ executionGrants: verifier });
    for (const auth of [bearerOnly, genericAuth]) {
      await expect(service.complete({ auth, protocol: 'chatCompletions', body: GO_BODY }))
        .rejects.toMatchObject({ code: 'credential_unavailable' });
    }
    // A client credential is only evidence when the sealed store confirms it.
    await expect(service.complete({ auth: clientCredentialAuth, protocol: 'chatCompletions', body: GO_BODY }))
      .rejects.toMatchObject({ code: 'credential_unavailable' });
    expect(vault.open).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('dispatches a verified owned grant with the program identity and a derived session', async () => {
    const verifier: TaskExecutionGrantVerifier = {
      verify: vi.fn(async () => ({ credentialRef: 'taskcred_fixture', version: 2 })),
    };
    const { service, execute } = serviceWith({ executionGrants: verifier });
    await service.complete({ auth: clientCredentialAuth, protocol: 'chatCompletions', body: GO_BODY });
    expect(verifier.verify).toHaveBeenCalledWith({
      webId: WEB_ID, clientId: 'task-client', clientSecret: 'task-secret',
      podUrl: 'https://pod.example/alice/', proof: 'fixture-proof', sessionId: 'fixture-local-session',
    });
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      invocationMetadata: expect.objectContaining({
        userAgent: expect.stringMatching(/^Xpod\//u),
        sessionId: expect.stringMatching(/^[A-Za-z0-9_-]{16,128}$/u),
      }),
    }));
  });

  it('requires provenance even if the same registered credential could identify a grant', async () => {
    const verify = vi.fn(async () => ({ credentialRef: 'taskcred_fixture', version: 2 }));
    const { service, execute, vault } = serviceWith({ executionGrants: { verify } });
    await expect(service.complete({
      auth: { ...clientCredentialAuth, localExecutionProof: undefined },
      protocol: 'chatCompletions', body: GO_BODY,
    })).rejects.toMatchObject({ code: 'credential_unavailable' });
    expect(verify).not.toHaveBeenCalled();
    expect(vault.open).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('replaces caller-supplied identity instead of forwarding it', async () => {
    const verifier: TaskExecutionGrantVerifier = {
      verify: async () => ({ credentialRef: 'taskcred_fixture', version: 2 }),
    };
    const { service, execute } = serviceWith({ executionGrants: verifier });
    await service.complete({
      auth: clientCredentialAuth,
      protocol: 'chatCompletions',
      body: GO_BODY,
      invocationMetadata: { userAgent: 'SomeOtherClient/9.9', sessionId: 'caller-chosen-session-0001' },
    });
    const metadata = execute.mock.calls[0]?.[0]?.invocationMetadata;
    expect(metadata).toBeDefined();
    expect(metadata?.userAgent).toMatch(/^Xpod\//u);
    expect(metadata?.sessionId).not.toBe('caller-chosen-session-0001');
  });

  it('keeps a stable session across a task and separates conversations', async () => {
    const verifier: TaskExecutionGrantVerifier = {
      verify: async () => ({ credentialRef: 'taskcred_fixture', version: 2 }),
    };
    const first = serviceWith({ executionGrants: verifier });
    const second = serviceWith({ executionGrants: verifier });
    const convo = (id: string) => ({
      model: `custom/${MODEL}`,
      messages: [{ role: 'user', content: 'write code' }],
      conversation: id,
    });
    await first.service.complete({ auth: clientCredentialAuth, protocol: 'chatCompletions', body: convo('conv-a') });
    await second.service.complete({ auth: clientCredentialAuth, protocol: 'chatCompletions', body: convo('conv-a') });
    await first.service.complete({
      auth: { ...clientCredentialAuth, localExecutionSession: 'different-fixture-session' },
      protocol: 'chatCompletions', body: convo('conv-a'),
    });
    const sessions = first.execute.mock.calls.map((call) => call[0]?.invocationMetadata?.sessionId);
    expect(sessions[0]).toBe(second.execute.mock.calls[0]?.[0]?.invocationMetadata?.sessionId);
    expect(sessions[0]).not.toBe(sessions[1]);
  });

  it('refuses the offering on a deployment that does not provide it', async () => {
    const verifier: TaskExecutionGrantVerifier = {
      verify: async () => ({ credentialRef: 'taskcred_fixture', version: 2 }),
    };
    const { service, execute, vault } = serviceWith({ executionGrants: verifier, deployment: 'cloud' });
    await expect(service.complete({ auth: clientCredentialAuth, protocol: 'chatCompletions', body: GO_BODY }))
      .rejects.toMatchObject({ code: 'credential_unavailable' });
    expect(vault.open).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('keeps a deployment refusal when the grant itself verifies', async () => {
    // Routing normally refuses a cloud dispatch first. This exercises the service gate on
    // its own, so an admitted route cannot turn a deployment rule into a grant question.
    const verifier = { verify: vi.fn(async () => ({ credentialRef: 'taskcred_fixture', version: 2 })) };
    const reached = serviceWith({ executionGrants: verifier, deployment: 'cloud' });
    const credentials = reached.service['credentials'] as GatewayCredentialStore;
    const stored = await credentials.listCredentials({ webId: WEB_ID, deployment: 'cloud' });
    const route = {
      provider: createDefaultProviderRegistry().requireProvider('custom'),
      model: MODEL,
      credential: stored[0]!,
      source: 'pod-credential' as const,
      failover: { allowedBeforeFirstEvent: true, committed: false, clientEventEmitted: false },
    };
    const router = {
      route: vi.fn(async () => route),
      canFailOver: vi.fn(() => false),
      markClientEventEmitted: vi.fn(),
    } as unknown as ModelRouter;
    const service = new AiGatewayService({
      deployment: 'cloud',
      registry: createDefaultProviderRegistry(),
      router,
      credentials,
      vault: { seal: vi.fn(), rewrap: vi.fn(), open: vi.fn(async () => ({ apiKey: 'synthetic-go-key' })) },
      runtimes: { get: vi.fn(() => ({ execute: vi.fn() })) } as unknown as ProviderRuntimeRegistry,
      executionGrants: verifier,
    });
    await expect(service.complete({ auth: clientCredentialAuth, protocol: 'chatCompletions', body: GO_BODY }))
      .rejects.toMatchObject({
        code: 'credential_unavailable',
        details: expect.objectContaining({ reason: 'deployment_unavailable', offeringId: GO_OFFERING }),
      });
    expect(verifier.verify).not.toHaveBeenCalled();
  });
});
