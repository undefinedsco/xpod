import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { CodexConfigAdapter } from '../src/contract/client-config'
import {
  createAiConnectionsClient as createCoreClient,
  AiConnectionsRequestError,
  normalizeProxyUrl,
  resolveAiConnectionsApiBase,
  PLATFORM_MODEL_ROLES,
  matchesPlatformModelRole,
} from '../src/contract/ai-connections-client'
// The wording lives with the applet now; the client hands over a code.
import {
  aiConnectionsErrorMessage as normalizeAiConnectionsThrownError,
  aiConnectionsErrorMessageForPayload as normalizeAiConnectionsErrorMessage,
  withDisplayableErrors,
} from '../src/error-wording'

// Hosts wrap the client so a thrown failure reads as a sentence; the tests below
// assert what a user would see, so they wrap it the same way.
/** The real decorated path production uses; it must preserve the binding. */
function wrappedPod(client: { podBaseUrl: string }): string {
  return withDisplayableErrors(client as never).podBaseUrl
}
const createAiConnectionsClient: typeof createCoreClient = (options) =>
  withDisplayableErrors(createCoreClient(options))

const WEB_ID = 'https://pod.example/alice/profile/card#me'
const POD_BASE = 'https://pod.example/alice/'

describe('AI Connection management client', () => {
  it('publishes the Gateway smart, fast, and decision wire roles once', () => {
    expect(PLATFORM_MODEL_ROLES).toEqual({
      smart: { id: 'linx' }, fast: { id: 'linx-lite' }, decision: { id: 'linx-decision' },
    })
  })

  it.each([
    ['linx', 'smart', true], ['LINX', 'smart', true], ['undefineds/linx', 'smart', true],
    ['UNDEFINEDS/LINX-LITE', 'fast', true], ['linx-lite', 'fast', true],
    ['other/linx', 'smart', false], ['org/linx-lite', 'fast', false], ['linx-lite', 'smart', false],
  ] as const)('matches only the published namespace for %s as %s', (id, role, expected) => {
    expect(matchesPlatformModelRole(id, role)).toBe(expected)
  })

  it('sends the SAME normalized Pod root on the wire that it reports as its binding', async () => {
    const sent: string[] = []
    const client = createCoreClient({ webId: WEB_ID, podBaseUrl: 'https://pod.example/alice/a',
      authenticatedFetch: (async (_input: unknown, init: { headers?: Record<string, string> }) => {
        sent.push(String(init?.headers?.['X-Xpod-Pod-Url']))
        return jsonResponse({ data: [] })
      }) as unknown as typeof fetch })
    // The raw constructor argument has no trailing slash; both the getter and
    // the header must carry the SAME normalized root.
    expect(client.podBaseUrl).toBe('https://pod.example/alice/a/')
    await client.listProviders()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toBe(client.podBaseUrl)
  })

  it('exposes an immutable normalized Pod root that distinguishes same-origin Pods', () => {
    const fetchStub = (async () => jsonResponse({})) as unknown as typeof fetch
    const make = (podBaseUrl: string) => createAiConnectionsClient({ webId: WEB_ID, podBaseUrl, authenticatedFetch: fetchStub })
    const a = make('https://pod.example/alice/a/')
    const b = make('https://pod.example/alice/b/')
    const noSlash = make('https://pod.example/alice/a')
    // Origin is identical for both Pods, so it can never prove identity.
    expect(a.apiBase).toBe(b.apiBase)
    expect(a.webId).toBe(b.webId)
    // The full normalized root is the identity, and it is slash-insensitive.
    expect(a.podBaseUrl).toBe('https://pod.example/alice/a/')
    expect(a.podBaseUrl).not.toBe(b.podBaseUrl)
    expect(noSlash.podBaseUrl).toBe(a.podBaseUrl)
    // The BINDING is immutable (non-configurable accessor) and never re-derived
    // from apiBase, while the client object itself stays extensible so
    // decoration and vi.spyOn keep working.
    expect(() => { (a as { podBaseUrl: string }).podBaseUrl = b.podBaseUrl }).toThrow()
    expect(a.podBaseUrl).toBe('https://pod.example/alice/a/')
    expect(Object.isFrozen(a)).toBe(false)
    expect(() => { (a as unknown as Record<string, unknown>).extra = 1 }).not.toThrow()
    // A decorated/wrapped client is still bound to the same Pod.
    expect(wrappedPod(a)).toBe('https://pod.example/alice/a/')
    for (const bad of ['https://pod.example/a/?x=1', 'https://pod.example/a/#f', 'https://pod.example/a/ ']) {
      expect(() => make(bad)).toThrow()
    }
  })

  it('reads the complete Gateway catalog without weakening attributable model lists', async () => {
    const authenticatedFetch = vi.fn(async () => jsonResponse({ data: [
      { id: 'linx', owned_by: 'undefineds', name: 'Gateway smart', apiKey: 'must-not-escape' },
      { id: 'linx-lite', provider: 'undefineds', display_name: 'Gateway fast' },
      { id: 'private-model', providerId: 'external-provider', displayName: 'Private' },
      { id: 'deepseek-v4-pro', owned_by: 'deepseek' },
      { id: 'unattributed-model' },
      { id: '' }, { id: 12 }, null,
    ] }))
    const client = createAiConnectionsClient({ webId: WEB_ID, podBaseUrl: POD_BASE, authenticatedFetch })
    await expect(client.listGatewayCatalogModels!()).resolves.toEqual([
      { id: 'linx', provider: 'undefineds', displayName: 'Gateway smart' },
      { id: 'linx-lite', provider: 'undefineds', displayName: 'Gateway fast' },
      { id: 'private-model', provider: 'external-provider', displayName: 'Private' },
      { id: 'deepseek-v4-pro', provider: 'deepseek' },
      { id: 'unattributed-model' },
    ])
    expect(authenticatedFetch).toHaveBeenCalledWith('https://pod.example/v1/models', expect.objectContaining({
      method: 'GET', credentials: 'omit', mode: 'cors',
      // The selected Pod binding travels with every gateway request so multi-Pod owners
      // select an exact repository-verified storage root (the API base keeps only the origin).
      headers: { accept: 'application/json', 'X-Xpod-Pod-Url': POD_BASE },
    }))
    await expect(client.listModels()).resolves.toEqual([{ id: 'deepseek-v4-pro', provider: 'deepseek' }])
    await expect(client.listGatewayModels!()).resolves.toEqual([{ id: 'deepseek-v4-pro', provider: 'deepseek' }])
  })

  it('keeps an HTTP 200 empty Gateway catalog distinct from a read failure', async () => {
    const client = createAiConnectionsClient({ webId: WEB_ID, podBaseUrl: POD_BASE,
      authenticatedFetch: vi.fn(async () => jsonResponse({ data: [] })),
    })
    await expect(client.listGatewayCatalogModels!()).resolves.toEqual([])
  })

  it('preserves separately routed owners without rewriting raw model ids', async () => {
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch: vi.fn(async () => jsonResponse({ data: [
        { id: 'team/shared', owned_by: 'openai', xpod_route_id: 'openai/team/shared' },
        { id: 'team/shared', owned_by: 'deepseek', xpod_route_id: 'deepseek/team/shared' },
        { id: 'plain', owned_by: 'openai' },
      ] })),
    })
    const models = [
      { id: 'team/shared', provider: 'openai', routeId: 'openai/team/shared' },
      { id: 'team/shared', provider: 'deepseek', routeId: 'deepseek/team/shared' },
      { id: 'plain', provider: 'openai' },
    ]
    await expect(client.listGatewayModels!()).resolves.toEqual(models)
    await expect(client.listGatewayCatalogModels!()).resolves.toEqual(models)
  })

  it.each([{}, { data: null }, { data: 'invalid' }])('rejects a malformed HTTP 200 Gateway catalog', async payload => {
    const client = createAiConnectionsClient({ webId: WEB_ID, podBaseUrl: POD_BASE,
      authenticatedFetch: vi.fn(async () => jsonResponse(payload)),
    })
    await expect(client.listGatewayCatalogModels!()).rejects.toThrow('invalid Gateway model catalog response')
    await expect(client.listGatewayModels!()).rejects.toThrow('invalid Gateway model catalog response')
  })

  it.each([401, 403, 502])('preserves HTTP %s from the Gateway catalog read', async status => {
    const client = createAiConnectionsClient({ webId: WEB_ID, podBaseUrl: POD_BASE,
      authenticatedFetch: vi.fn(async () => jsonResponse({ error: 'gateway_request_failed', secret: 'must-not-escape' }, status)),
    })
    const error = await client.listGatewayCatalogModels!().catch((error: unknown) => error)
    expect(error).toBeInstanceOf(AiConnectionsRequestError)
    expect(error).toMatchObject({ status })
    expect((error as Error).message).not.toContain('must-not-escape')
  })

  it('does not turn a Gateway transport failure into an empty catalog', async () => {
    const client = createAiConnectionsClient({ webId: WEB_ID, podBaseUrl: POD_BASE,
      authenticatedFetch: vi.fn(async () => { throw new Error('transport unavailable') }),
    })
    await expect(client.listGatewayCatalogModels!()).rejects.toThrow('transport unavailable')
  })

  it('preserves safe actionable timeout wording through client and display boundaries', async () => {
    const code = 'provider_request_timeout'
    const status = 504
    const expected = '模型服务请求超时。请检查网络或代理设置，稍后重试同步模型。'
    const client = createAiConnectionsClient({
      webId: WEB_ID, podBaseUrl: POD_BASE,
      authenticatedFetch: vi.fn(async () => jsonResponse({
        error: code,
        message: 'https://private.example/?token=secret Bearer private-token',
        providerMessage: 'sk-private-secret-token',
      }, status)),
    })
    const error = await client.discoverModels('openai').catch((error: unknown) => error)
    expect(error).toBeInstanceOf(AiConnectionsRequestError)
    expect(error).toMatchObject({ code, status, message: expected })
    expect(normalizeAiConnectionsThrownError(error)).toBe(expected)
    expect(normalizeAiConnectionsThrownError(new Error(expected))).toBe(expected)
    expect(normalizeAiConnectionsThrownError(new Error(`${code}: https://private.example/?token=secret`))).toBe(expected)
    expect(expected).not.toMatch(/登录|Xpod|private|secret/)
  })

  it.each([
    [401, 'Please sign in again to continue.'],
    [403, 'AI Connection permission was denied.'],
    [500, 'AI Connection request failed. Please try again.'],
  ] as const)('preserves unknown failure fallback for HTTP %s', (status, expected) => {
    expect(normalizeAiConnectionsErrorMessage({ error: 'unrecognized' }, status)).toBe(expected)
  })

  it.each(['oauth_refresh_failed', 'oauth_refresh_unavailable', 'oauth_session_reauth_required', 'oauth_refresh_token_required'])(
    'preserves the actionable %s message', (code) => {
      const message = normalizeAiConnectionsErrorMessage({ error: code }, 409)
      expect(message).toContain('订阅登录态')
      expect(normalizeAiConnectionsThrownError(new Error(message))).toBe(message)
    },
  )

  it('keeps OAuth authentication failure metadata and actionable subscription wording', async () => {
    const scoped = createAiConnectionsClient({
      webId: WEB_ID, podBaseUrl: POD_BASE,
      authenticatedFetch: vi.fn(async () => jsonResponse({
        error: 'provider_models_fetch_failed', providerStatus: 401,
      }, 502)),
    })
    const error = await scoped.discoverModels('kimi', {
      credentialId: 'subscription', offeringId: 'subscription-key',
      authMode: 'deviceCodeOAuth', secret: { accessToken: 'expired-access' },
    }).catch((error: unknown) => error)
    expect(error).toBeInstanceOf(AiConnectionsRequestError)
    expect(error).toMatchObject({ code: 'provider_models_fetch_failed', providerStatus: 401 })
    expect((error as Error).message).toBe("\u8ba2\u9605\u767b\u5f55\u6001\u4e0d\u53ef\u7528\uff0c\u8bf7\u91cd\u8bfb\u767b\u5f55\u6001\u6216\u91cd\u65b0\u767b\u5f55\u540e\u518d\u540c\u6b65\u6a21\u578b\u3002")
    expect(normalizeAiConnectionsThrownError(error)).toBe("\u8ba2\u9605\u767b\u5f55\u6001\u4e0d\u53ef\u7528\uff0c\u8bf7\u91cd\u8bfb\u767b\u5f55\u6001\u6216\u91cd\u65b0\u767b\u5f55\u540e\u518d\u540c\u6b65\u6a21\u578b\u3002")
  })

  it.each([
    ['local_session_refresh_failed', 502, '订阅登录态自动刷新失败，请稍后重试。'],
    ['local_session_reauth_required', 409, '订阅登录态已失效，请在原客户端重新登录后重读，或使用设备码登录。'],
    ['local_session_missing_refresh_token', 409, '订阅登录态已失效，请在原客户端重新登录后重读，或使用设备码登录。'],
  ])('preserves actionable import failure %s through both error boundaries', (code, status, expected) => {
    const message = normalizeAiConnectionsErrorMessage({ error: code }, status as number)
    expect(message).toBe(expected)
    expect(normalizeAiConnectionsThrownError(new Error(message))).toBe(expected)
  })

  it('issues and revokes Xpod keys through the Account client-credentials capability, never the removed Gateway key routes', async () => {
    const requests: Array<{ path: string; method?: string }> = []
    const authenticatedFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ path: new URL(String(input)).pathname, method: init?.method })
      throw new Error(`unexpected Pod request: ${String(input)}`)
    }) as unknown as typeof fetch
    const create = vi.fn(async () => ({
      apiKey: 'sk-Y2xpZW50OnNlY3JldA==',
      clientId: 'client',
      resource: 'https://id.example/.account/credentials/one/',
    }))
    const list = vi.fn(async () => [
      { clientId: 'client', label: 'client', resource: 'https://id.example/.account/credentials/one/', webId: WEB_ID },
      { clientId: 'other', label: 'other', resource: 'https://id.example/.account/credentials/two/', webId: WEB_ID },
    ])
    const revoke = vi.fn(async () => undefined)
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
      clientCredentials: { create, list, revoke },
    })

    // Listing is Account metadata only: identity plus the resource that revokes
    // it, and never a secret or a durable "applied" claim the Account cannot make.
    const listed = await client.listGatewayKeys()
    expect(listed).toHaveLength(2)
    expect(listed[0]).toMatchObject({
      id: 'client',
      kind: 'client-credentials',
      clientCredentialId: 'client',
      credentialResource: 'https://id.example/.account/credentials/one/',
      name: 'client',
      owner: WEB_ID,
      plaintextAvailable: false,
    })
    expect(listed[0].maskedHint).toBeUndefined()

    const created = await client.createGatewayKey({ name: 'Work laptop' })
    expect(create).toHaveBeenCalledWith({ name: 'Work laptop', webId: WEB_ID })
    expect(created.plaintext).toBe('sk-Y2xpZW50OnNlY3JldA==')
    expect(created.record).toMatchObject({
      id: 'client',
      kind: 'client-credentials',
      clientCredentialId: 'client',
      credentialResource: 'https://id.example/.account/credentials/one/',
      name: 'Work laptop',
      owner: WEB_ID,
    })

    await client.deleteGatewayKey('client')
    expect(revoke).toHaveBeenCalledWith({
      clientId: 'client',
      resource: 'https://id.example/.account/credentials/one/',
      webId: WEB_ID,
    })

    // Not one byte of this flow touches a Pod route: the Gateway key routes are gone.
    expect(requests).toEqual([])
    expect('updateGatewayKey' in client).toBe(false)
    expect('revealGatewayKey' in client).toBe(false)
  })

  it('fails closed without an Account capability instead of falling back to a removed Gateway route', async () => {
    const authenticatedFetch = vi.fn(async () => jsonResponse({ data: [] })) as unknown as typeof fetch
    const client = createAiConnectionsClient({ webId: WEB_ID, podBaseUrl: POD_BASE, authenticatedFetch })

    await expect(client.listGatewayKeys()).rejects.toThrow(/Account/i)
    await expect(client.createGatewayKey({ name: 'Work laptop' })).rejects.toThrow(/Account/i)
    await expect(client.deleteGatewayKey('client')).rejects.toThrow(/Account/i)
    expect(authenticatedFetch).not.toHaveBeenCalled()
  })

  it('refuses to destroy a key the Account no longer lists and never fabricates the wrapper back', async () => {
    const authenticatedFetch = vi.fn(async () => jsonResponse({ data: [] })) as unknown as typeof fetch
    const revoke = vi.fn(async () => undefined)
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
      clientCredentials: { create: vi.fn(), list: vi.fn(async () => []), revoke },
    })

    await expect(client.deleteGatewayKey('client'))
      .rejects.toThrow('账号服务中已找不到该客户端凭据，请刷新后重试。')
    expect(revoke).not.toHaveBeenCalled()
    expect(authenticatedFetch).not.toHaveBeenCalled()
  })


  it('rejects proxy credentials because proxy auth is not stored in the Pod secret cell', () => {
    expect(() => normalizeProxyUrl('https://user:password@proxy.example:8443'))
      .toThrow('invalid_proxy_url')
  })

  it('derives the management API from the current Pod and uses authenticated fetch', async () => {
    const authenticatedFetch = vi.fn(async () => new Response(JSON.stringify({ data: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
    })

    await client.listModels()

    expect(resolveAiConnectionsApiBase(POD_BASE)).toBe('https://pod.example')
    expect(authenticatedFetch).toHaveBeenCalledWith(
      'https://pod.example/v1/models',
      expect.objectContaining({
        method: 'GET',
        credentials: 'omit',
        mode: 'cors',
      }),
    )
  })

  it('loads safe current-identity Provider status from the AI Connection product route', async () => {
    const authenticatedFetch = vi.fn(async () => new Response(JSON.stringify({
      data: [{
        provider: 'kimi',
        status: 'connected',
        authMode: 'deviceCodeOAuth',
        accountLabel: 'user@example.com',
        baseUrl: 'https://proxy.example/v1',
        deployment: 'cloud',
        webId: WEB_ID,
        metadata: { token: 'secret' },
        connect: {
          modes: ['deviceCodeOAuth', 'browserAssistedApiKey'],
          configured: true,
        },
      }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
    })

    const providers = await client.listProviders()

    expect(authenticatedFetch).toHaveBeenCalledWith(
      'https://pod.example/api/ai/providers',
      expect.objectContaining({ method: 'GET' }),
    )
    expect(providers).toMatchObject([{
      id: 'kimi',
      name: 'Kimi',
      credentials: [{
        id: 'kimi:current',
        offeringId: 'subscription-key',
        authMode: 'deviceCode',
        label: 'user@example.com',
        enabled: true,
        priority: 0,
        health: 'healthy',
        baseUrl: 'https://proxy.example/v1',
        version: 0,
      }],
      status: 'available',
    }])
    expect(providers[0]?.offerings).toEqual([])
    expect(providers[0]?.selectedModels).toEqual([])
    expect(JSON.stringify(providers)).not.toMatch(/deployment|webId|metadata|secret/)
  })

  it('parses grouped Provider credentials without exposing secrets', async () => {
    const authenticatedFetch = vi.fn(async () => new Response(JSON.stringify({
      data: [{
        id: 'bailian',
        name: 'Alibaba Bailian',
        status: 'available',
        offerings: [
          {
            id: 'pay-as-you-go', label: 'Pay as You Go', productLabel: 'Alibaba Bailian', lifecycle: 'active',
            kind: 'api-platform', authModes: ['apiKey'], runtimeProviderIds: ['bailian'],
            credentialPrefixHints: ['sk-'], consoleUrl: 'https://console.example',
            subscriptionUrl: 'https://subscribe.example',
            endpoints: [{ protocol: 'chatCompletions', baseUrl: 'https://api.example/v1', region: 'cn' }],
            modelDiscovery: { strategy: 'openaiCompatible', path: '/models', endpointProtocol: 'chatCompletions' },
            quota: { strategy: 'providerApi', url: 'https://quota.example' },
            usagePolicyUrl: 'https://policy.example', region: 'cn',
          },
          { id: 'coding-plan', label: 'Coding Plan', kind: 'token-plan', authModes: ['apiKey'], runtimeProviderIds: ['bailian-coding-plan'] },
          { id: 'token-plan', label: 'Token Plan', kind: 'token-plan', authModes: ['apiKey'], runtimeProviderIds: ['bailian-token-plan'] },
        ],
        credentials: [
          { id: 'cred-payg', offeringId: 'pay-as-you-go', authMode: 'apiKey', label: 'PAYG', enabled: true, priority: 10, health: 'healthy', maskedHint: 'sk-...payg', version: 1, apiKey: 'sk-secret-payg' },
          { id: 'cred-coding', offeringId: 'coding-plan', authMode: 'apiKey', label: 'Coding', enabled: true, priority: 20, health: 'unknown', maskedHint: 'sk-...code', version: 2, encryptedSecret: 'ciphertext-coding' },
          { id: 'cred-token', offeringId: 'token-plan', authMode: 'apiKey', label: 'Token', enabled: false, priority: 30, health: 'expired', expiresAt: '2026-08-08T00:00:00.000Z', maskedHint: 'sk-...tokn', version: 3, accessToken: 'token-secret' },
        ],
        selectedModels: [
          { id: 'qwen-max', provider: 'bailian', secret: 'model-secret' },
        ],
      }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
    })

    const providers = await client.listProviders()

    expect(providers).toMatchObject([{
      id: 'bailian',
      name: 'Alibaba Bailian',
      offerings: [
        {
          id: 'pay-as-you-go', productLabel: 'Alibaba Bailian', lifecycle: 'active', credentialPrefixHints: ['sk-'],
          consoleUrl: 'https://console.example', subscriptionUrl: 'https://subscribe.example',
          endpoints: [{ protocol: 'chatCompletions', baseUrl: 'https://api.example/v1', region: 'cn' }],
          modelDiscovery: { strategy: 'openaiCompatible', path: '/models', endpointProtocol: 'chatCompletions' },
          quota: { strategy: 'providerApi', url: 'https://quota.example' },
          usagePolicyUrl: 'https://policy.example', region: 'cn',
        },
        { id: 'coding-plan' },
        { id: 'token-plan' },
      ],
      credentials: [
        { id: 'cred-payg', offeringId: 'pay-as-you-go', authMode: 'apiKey' },
        { id: 'cred-coding', offeringId: 'coding-plan', authMode: 'apiKey' },
        { id: 'cred-token', offeringId: 'token-plan', authMode: 'apiKey' },
      ],
      selectedModels: [{ id: 'qwen-max', provider: 'bailian' }],
      status: 'available',
    }])
    expect(JSON.stringify(providers)).not.toMatch(/encryptedSecret|accessToken|sk-secret|ciphertext|token-secret|model-secret/)
  })

  it('creates API-key credentials through the Provider credential-pool route without exposing secrets', async () => {
    const authenticatedFetch = vi.fn(async () => new Response(JSON.stringify({
      credential: {
        id: 'openai-key-work',
        provider: 'openai',
        offeringId: 'api-platform',
        authMode: 'apiKey',
        label: 'Work key',
        enabled: true,
        priority: 20,
        health: 'healthy',
        maskedHint: 'sk-...work',
        baseUrl: 'https://proxy.example/v1',
        version: 1,
        encryptedSecret: 'ciphertext',
      },
    }), { status: 201, headers: { 'content-type': 'application/json' } }))
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
    })

    const credential = await client.createApiKeyCredential('openai', {
      offeringId: 'api-platform',
      apiKey: 'sk-new-secret',
      label: 'Work key',
      baseUrl: 'https://proxy.example/v1',
      priority: 20,
    })

    expect(authenticatedFetch).toHaveBeenCalledWith(
      'https://pod.example/api/ai/providers/openai/credentials/api-key',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          offeringId: 'api-platform',
          apiKey: 'sk-new-secret',
          label: 'Work key',
          baseUrl: 'https://proxy.example/v1',
          priority: 20,
        }),
      }),
    )
    expect(credential).toMatchObject({
      id: 'openai-key-work',
      offeringId: 'api-platform',
      authMode: 'apiKey',
      label: 'Work key',
      maskedHint: 'sk-...work',
      baseUrl: 'https://proxy.example/v1',
      version: 1,
    })
    expect(JSON.stringify(credential)).not.toMatch(/sk-new-secret|ciphertext/)
  })

  it('patches, deletes, and tests exact Provider credentials through credential-pool routes', async () => {
    const authenticatedFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/api/ai/providers/openai/credentials/openai-key-work')) {
        return new Response(JSON.stringify({
          credential: {
            id: 'openai-key-work',
            provider: 'openai',
            offeringId: 'api-platform',
            authMode: 'apiKey',
            label: 'Paused key',
            enabled: false,
            priority: 30,
            health: 'unknown',
            version: 8,
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.endsWith('/api/ai/providers/openai/credentials/test')) {
        return new Response(JSON.stringify({
          result: {
            status: 'ok',
            checkedAt: '2026-08-08T00:00:00.000Z',
            apiKey: 'must-not-return',
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      throw new Error(`unexpected url: ${url}`)
    }) as unknown as typeof fetch
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
    })

    await client.updateProviderCredential('openai', 'openai-key-work', {
      expectedVersion: 7,
      apiKey: 'replacement-key',
      label: 'Paused key',
      enabled: false,
      priority: 30,
      baseUrl: 'https://proxy.example/v1',
    })
    await client.deleteProviderCredential('openai', 'openai-key-work')
    const result = await client.testProviderCredential('openai', { credentialId: 'openai-key-work' })

    expect(authenticatedFetch).toHaveBeenNthCalledWith(
      1,
      'https://pod.example/api/ai/providers/openai/credentials/openai-key-work',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({
          expectedVersion: 7,
          apiKey: 'replacement-key',
          label: 'Paused key',
          enabled: false,
          priority: 30,
          baseUrl: 'https://proxy.example/v1',
        }),
      }),
    )
    expect(authenticatedFetch).toHaveBeenNthCalledWith(
      2,
      'https://pod.example/api/ai/providers/openai/credentials/openai-key-work',
      expect.objectContaining({ method: 'DELETE' }),
    )
    expect(authenticatedFetch).toHaveBeenNthCalledWith(
      3,
      'https://pod.example/api/ai/providers/openai/credentials/test',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ credentialId: 'openai-key-work' }),
      }),
    )
    expect(result).toEqual({
      status: 'ok',
      checkedAt: '2026-08-08T00:00:00.000Z',
    })
  })

  it('discovers the AI Connection service-access descriptor with authenticated fetch', async () => {
    const authenticatedFetch = vi.fn(async () => new Response(JSON.stringify({
      appletId: 'co.undefineds.ai-connections',
      service: {
        webId: 'https://id.example/xpod/profile/card#me',
        label: 'Xpod AI Connection',
      },
      resources: [],
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
    })

    await expect(client.getServiceAccess()).resolves.toMatchObject({
      appletId: 'co.undefineds.ai-connections',
    })
    expect(authenticatedFetch).toHaveBeenCalledWith(
      'https://pod.example/api/applets/service-access/ai-connections',
      expect.objectContaining({ method: 'GET' }),
    )
  })

  it('normalizes service-access discovery failures', async () => {
    const authenticatedFetch = vi.fn(async () => new Response(JSON.stringify({
      error: 'AI Connection service identity is unavailable',
    }), { status: 503, headers: { 'content-type': 'application/json' } }))
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
    })

    await expect(client.getServiceAccess()).rejects.toThrow(
      'AI Connection service identity is unavailable',
    )
  })

  it('does not expose secrets from non-OK server errors', async () => {
    const leaked = [
      'sk-live-secret',
      'xpod_once_secret',
      'apiKey=provider-secret',
      'token=provider-token',
      'Authorization: Bearer provider-bearer',
      '{"secret":"json-secret"}',
    ].join(' ')
    const authenticatedFetch = vi.fn(async () => new Response(JSON.stringify({
      error: leaked,
    }), { status: 500, headers: { 'content-type': 'application/json' } }))
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
    })

    await expect(client.listModels()).rejects.toThrow(
      'AI Connection request failed. Please try again.',
    )
    await expect(client.listModels()).rejects.not.toThrow(/sk-|xpod_|apiKey|token|Bearer|json-secret/)
  })

  it('keeps useful allowlisted server codes without exposing raw details', async () => {
    const responses = [
      { code: 'not_configured', error: 'not_configured: missing token sk-live-secret' },
      { code: 'unsupported', error: 'unsupported: Authorization Bearer provider-secret' },
    ]
    const authenticatedFetch = vi.fn(async () => new Response(JSON.stringify(responses.shift()), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    }))
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
    })

    const messages: string[] = []
    for (let index = 0; index < 2; index += 1) {
      try {
        await client.quota('openai')
      } catch (error) {
        messages.push(error instanceof Error ? error.message : String(error))
      }
    }
    expect(messages).toEqual([
      'OpenAI connection is not configured.',
      'OpenAI does not support this operation.',
    ])
  })

  it('maps quota lookup failures to an honest unsupported message', async () => {
    const responses = [
      { error: 'Provider quota lookup failed' },
      { error: 'Provider quota adapter not found' },
      { error: 'Provider credential not found for current identity' },
    ]
    const authenticatedFetch = vi.fn(async () => new Response(JSON.stringify(responses.shift()), {
      status: responses.length === 2 ? 500 : 404,
      headers: { 'content-type': 'application/json' },
    }))
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
    })

    const messages: string[] = []
    for (let index = 0; index < 3; index += 1) {
      try {
        await client.quota('custom', true)
      } catch (error) {
        messages.push(error instanceof Error ? error.message : String(error))
      }
    }
    expect(messages).toEqual([
      '该接入方式不支持查询官方额度。',
      '该接入方式不支持查询官方额度。',
      '当前身份没有可用的额度凭证。',
    ])
    expect(messages.join(' ')).not.toMatch(/sk-|token|Bearer|provider-secret/)
  })

  it('forwards offering identity through quota status and refresh requests', async () => {
    const authenticatedFetch = vi.fn(async () => new Response(JSON.stringify({
      credential: 'credentials.ttl#bailian-token',
      status: 'unsupported',
      windows: [],
      observedAt: '2026-08-09T00:00:00.000Z',
      expiresAt: '2026-08-09T01:00:00.000Z',
      source: 'bailian:console-only',
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
    })

    await client.quota('bailian', false, {
      offeringId: 'token-plan',
      credentialIri: 'credentials.ttl#bailian-token',
    })
    await client.quota('bailian', true, {
      offeringId: 'token-plan',
      credentialId: 'credentials.ttl#bailian-token',
      credentialIri: 'credentials.ttl#bailian-token',
    })

    expect(authenticatedFetch).toHaveBeenNthCalledWith(
      1,
      'https://pod.example/api/ai/gateway/providers/bailian/quota/status?credentialIri=credentials.ttl%23bailian-token&offeringId=token-plan',
      expect.objectContaining({ method: 'GET' }),
    )
    expect(JSON.parse(String(authenticatedFetch.mock.calls[1]?.[1]?.body))).toMatchObject({
      offeringId: 'token-plan',
      credentialId: 'credentials.ttl#bailian-token',
      credentialIri: 'credentials.ttl#bailian-token',
    })
  })

  it('normalizes only attributable models from the current-identity model catalog', async () => {
    const authenticatedFetch = vi.fn(async () => new Response(JSON.stringify({
      data: [
        {
          id: 'gpt-5.4',
          provider: 'openai',
          name: 'GPT-5.4',
          context_window: 200_000,
          protocols: ['responses', 'chat-completions'],
          secret: 'must-not-escape',
        },
        { id: 'qwen3-max', owned_by: 'dashscope' },
        // An explicit, registered Pod provider is OWNERSHIP, so a real Pod model
        // whose bare id collides with a Gateway platform routing role survives.
        { id: 'linx-lite', provider: 'openai' },
        // Ownership, not the role name, decides. These owners are not registered
        // Pod providers, so the rows stay out of the Pod model list.
        { id: 'linx-lite', owned_by: 'xpod-builtin' },
        { id: 'linx', owned_by: 'platform-undefineds' },
        { id: 'unattributed-model' },
        // No owner at all: a bare platform-role id (and its protocol namespace) is
        // the Gateway's own routing entry, never a Pod model.
        { id: 'linx' },
        { id: 'undefineds/linx-lite' },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
    })

    const models = await client.listModels()

    expect(authenticatedFetch).toHaveBeenCalledWith(
      'https://pod.example/v1/models',
      expect.objectContaining({ method: 'GET' }),
    )
    expect(models).toEqual([
      {
        id: 'gpt-5.4',
        provider: 'openai',
        displayName: 'GPT-5.4',
        contextWindow: 200_000,
        protocols: ['responses', 'chat-completions'],
      },
      { id: 'qwen3-max', provider: 'bailian' },
      { id: 'linx-lite', provider: 'openai' },
    ])
    expect(JSON.stringify(models)).not.toContain('must-not-escape')
  })

  /**
   * The production deployment payload, verbatim: a `builtin:true, readOnly:true`
   * `xpod-builtin` row whose selected models are owned by that same id, plus the
   * matching `/v1/models` list. Root observed this shape on 0.4.33.
   *
   * The Pod vocabulary must keep rejecting that owner (it is not something a
   * user can connect), while the declared directory must report it. Before the
   * fix both calls returned `[]`, which is why the mounted model page rendered
   * zero providers and zero models.
   */
  const PRODUCTION_BUILTIN_PROVIDERS = {
    data: [{
      id: 'xpod-builtin',
      name: 'Xpod',
      status: 'available',
      builtin: true,
      readOnly: true,
      offerings: [],
      credentials: [],
      selectedModels: [
        { id: 'linx', provider: 'xpod-builtin', displayName: 'linx', protocols: ['chatCompletions', 'responses'] },
        { id: 'linx-lite', provider: 'xpod-builtin', displayName: 'linx-lite', protocols: ['chatCompletions', 'responses'] },
      ],
    }],
  }
  const PRODUCTION_GATEWAY_MODELS = {
    object: 'list',
    data: [
      { id: 'linx', object: 'model', owned_by: 'xpod-builtin', display_name: 'linx', protocols: ['chatCompletions', 'responses'] },
      { id: 'linx-lite', object: 'model', owned_by: 'xpod-builtin', display_name: 'linx-lite', protocols: ['chatCompletions', 'responses'] },
    ],
  }
  const productionFetch = () => vi.fn(async (input: RequestInfo | URL) => new Response(
    JSON.stringify(String(input).endsWith('/v1/models') ? PRODUCTION_GATEWAY_MODELS : PRODUCTION_BUILTIN_PROVIDERS),
    {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'X-Xpod-Builtin-Providers': 'xpod-builtin',
        'Access-Control-Expose-Headers': 'X-Xpod-Builtin-Providers',
      },
    },
  ))

  it('reports the declared deployment built-in without admitting it to the Pod provider vocabulary', async () => {
    const authenticatedFetch = productionFetch()
    const client = createAiConnectionsClient({ webId: WEB_ID, podBaseUrl: POD_BASE, authenticatedFetch })

    await expect(client.listBuiltinProviders!()).resolves.toEqual([{
      id: 'xpod-builtin',
      name: 'Xpod',
      status: 'available',
      models: [
        { id: 'linx', displayName: 'linx', provider: 'xpod-builtin' },
        { id: 'linx-lite', displayName: 'linx-lite', provider: 'xpod-builtin' },
      ],
    }])
    // The Pod list keeps its own vocabulary: a deployment id is not connectable.
    await expect(client.listProviders()).resolves.toEqual([])
    await expect(client.listModels()).resolves.toEqual([])
    // Everything a client may READ about the deployment is still projected.
    await expect(client.listGatewayCatalogModels!()).resolves.toEqual([
      { id: 'linx', displayName: 'linx', provider: 'xpod-builtin' },
      { id: 'linx-lite', displayName: 'linx-lite', provider: 'xpod-builtin' },
    ])
  })

  it('rejects a declared row whose credentials or offerings would contradict readOnly', async () => {
    const client = (data: unknown[]) => createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch: vi.fn(async () => jsonResponse({ data })),
    })
    const declared = PRODUCTION_BUILTIN_PROVIDERS.data[0]!

    await expect(client([{ ...declared, readOnly: false }]).listBuiltinProviders!()).resolves.toEqual([])
    await expect(client([{ ...declared, builtin: false }]).listBuiltinProviders!()).resolves.toEqual([])
    await expect(client([{ ...declared, credentials: [{ id: 'stolen' }] }]).listBuiltinProviders!()).resolves.toEqual([])
    await expect(client([{ ...declared, offerings: [{ id: 'api-platform' }] }]).listBuiltinProviders!()).resolves.toEqual([])
    // A model owned by somebody else is that owner's entry, not this provider's.
    await expect(client([{
      ...declared,
      selectedModels: [
        ...declared.selectedModels,
        { id: 'gpt-5', provider: 'openai' },
      ],
    }]).listBuiltinProviders!()).resolves.toEqual([{
      id: 'xpod-builtin',
      name: 'Xpod',
      status: 'available',
      models: [
        { id: 'linx', displayName: 'linx', provider: 'xpod-builtin' },
        { id: 'linx-lite', displayName: 'linx-lite', provider: 'xpod-builtin' },
      ],
    }])
  })

  it('keeps a declared read-only row with a known provider id out of the mutable surface', async () => {
    // The reviewer's objection was grounded only in the vocabulary allowlist, so
    // the id here is a vocabulary id on purpose: the exclusion must come from the
    // builtin+readOnly declaration, not from the id being unfamiliar.
    const builtinRow = {
      ...PRODUCTION_BUILTIN_PROVIDERS.data[0]!,
      id: 'openai',
      name: 'Deployment OpenAI',
      readOnly: true,
      builtin: true,
      selectedModels: [
        { id: 'linx', provider: 'openai', displayName: 'linx' },
      ],
    }
    const personalRow = {
      id: 'openai',
      name: 'OpenAI',
      status: 'available',
      offerings: [],
      credentials: [],
      selectedModels: [{ id: 'gpt-5', provider: 'openai' }],
    }
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      // Same id, two rows: the declared one and the user's own connection.
      authenticatedFetch: vi.fn(async () => jsonResponse({ data: [builtinRow, personalRow] })),
    })

    // Read-only: it is a directory entry, catalogued and nothing else.
    await expect(client.listBuiltinProviders!()).resolves.toEqual([{
      id: 'openai',
      name: 'Deployment OpenAI',
      status: 'available',
      models: [{ id: 'linx', displayName: 'linx', provider: 'openai' }],
    }])
    // Mutable: only the ordinary personal row, so nothing declared read-only can
    // be edited, credentialed, or selected through the provider surface.
    const providers = await client.listProviders()
    expect(providers.map((provider) => provider.id)).toEqual(['openai'])
    expect(providers[0]?.selectedModels).toEqual([{ id: 'gpt-5', provider: 'openai' }])
    expect(JSON.stringify(providers)).not.toContain('linx')
  })

  it('declares whether key management exists instead of only failing when probed', async () => {
    const without = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch: productionFetch(),
    })
    expect(without.gatewayKeyManagement).toBe(false)

    const withCapability = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch: productionFetch(),
      clientCredentials: { list: vi.fn(async () => []), create: vi.fn(), revoke: vi.fn() } as never,
    })
    expect(withCapability.gatewayKeyManagement).toBe(true)
  })

  it('binds provider operations to the fixed provider route and current identity fetch', async () => {
    const authenticatedFetch = vi.fn(async () => new Response(JSON.stringify({
      mode: 'browserAssistedApiKey',
      status: 'pending',
      provider: 'openai',
      attemptId: 'attempt-1',
      state: 'state-1',
      signature: 'signature-1',
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
    })

    await client.beginConnect('openai', 'deviceCodeOAuth', {
      offeringId: 'official-subscription',
      authorizationMethodId: 'device-code',
    })

    expect(authenticatedFetch).toHaveBeenCalledWith(
      'https://pod.example/api/ai/gateway/providers/openai/connect/begin',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          mode: 'deviceCodeOAuth',
          offeringId: 'official-subscription',
          authorizationMethodId: 'device-code',
        }),
      }),
    )
  })

  it('cancels a Provider Connect attempt without exposing attempt secrets in the URL', async () => {
    const authenticatedFetch = vi.fn(async () => new Response(JSON.stringify({
      mode: 'deviceCodeOAuth',
      status: 'cancelled',
      provider: 'kimi',
      attemptId: 'attempt-1',
      state: 'state-1',
      signature: 'signature-1',
          offeringId: 'subscription-key',
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
    })

    await client.cancelConnect('kimi', {
      attemptId: 'attempt-1',
      state: 'state-1',
      signature: 'signature-1',
          offeringId: 'subscription-key',
    })

    expect(authenticatedFetch).toHaveBeenCalledWith(
      'https://pod.example/api/ai/gateway/providers/kimi/connect/cancel',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          attemptId: 'attempt-1',
          state: 'state-1',
          signature: 'signature-1',
          offeringId: 'subscription-key',
        }),
      }),
    )
  })

  it('routes browser OAuth polling, cancellation and status with its explicit mode', async () => {
    const authenticatedFetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse({
      provider: 'openai', mode: 'authorizationCodeOAuth', status: 'authorization_pending',
    }))
    const client = createAiConnectionsClient({ webId: WEB_ID, podBaseUrl: POD_BASE, authenticatedFetch })
    const attempt = { mode: 'authorizationCodeOAuth' as const, attemptId: 'browser-1', state: 'state', signature: 'sig' }
    expect((await client.pollDevice('openai', attempt)).mode).toBe('authorizationCodeOAuth')
    await client.cancelConnect!('openai', attempt)
    await client.connectStatus('openai', attempt)
    for (const call of authenticatedFetch.mock.calls.slice(0, 2)) {
      expect(JSON.parse((call as unknown as [string, RequestInit])[1].body as string)).toMatchObject(attempt)
    }
    expect(authenticatedFetch.mock.calls[2]?.[0]).toContain('mode=authorizationCodeOAuth')
  })

  it('disconnects a specific Provider credential when credentialId is supplied', async () => {
    const authenticatedFetch = vi.fn(async () => new Response(JSON.stringify({
      record: {
        id: 'cloud-kimi-oauth',
        credentialIri: 'https://pod.example/alice/settings/credentials/kimi.ttl#cloud-kimi-oauth',
        webId: WEB_ID,
        provider: 'kimi',
        authMode: 'oauth',
        status: 'disconnected',
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
    })

    await client.disconnect('kimi', 'cloud-kimi-oauth')

    expect(authenticatedFetch).toHaveBeenCalledWith(
      'https://pod.example/api/ai/gateway/providers/kimi/connect?credentialId=cloud-kimi-oauth',
      expect.objectContaining({ method: 'DELETE' }),
    )
  })

  it('removes infrastructure deployment fields from Connect responses', async () => {
    const authenticatedFetch = vi.fn(async () => new Response(JSON.stringify({
      mode: 'browserAssistedApiKey',
      status: 'pending',
      provider: 'openai',
      deployment: 'cloud',
      attemptId: 'attempt-1',
      state: 'state-1',
      signature: 'signature-1',
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
    })

    const result = await client.beginConnect('openai', 'browserAssistedApiKey')

    expect(result).not.toHaveProperty('deployment')
  })

  it('rejects unknown providers before constructing a request path', async () => {
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch: vi.fn(),
    })

    await expect(client.beginConnect('evil/provider' as never, 'browserAssistedApiKey'))
      .rejects.toThrow('Unsupported AI provider')
  })

  it('discovers provider models through the server-side refresh route', async () => {
    const authenticatedFetch = vi.fn(async () => new Response(JSON.stringify({
      provider: 'kimi',
      credential: 'https://pod.example/alice/.data/credentials.ttl#kimi',
      models: [
        { id: 'kimi-k2', displayName: 'Kimi K2', modelType: 'chat' },
        { id: 'moonshot-v1-8k', capabilities: ['function_calling'] },
        { id: 'text-embedding-3-large', modelType: 'embedding' },
        { id: 'ft-mine', modelType: 'not-a-type' },
        { invalid: true },
      ],
      observedAt: '2026-08-06T00:00:00.000Z',
      source: 'kimi:/models',
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
    })

    const discovery = await client.discoverModels('kimi')

    expect(authenticatedFetch).toHaveBeenCalledWith(
      'https://pod.example/api/ai/gateway/providers/kimi/models/refresh',
      expect.objectContaining({ method: 'POST' }),
    )
    expect(discovery).toEqual({
      provider: 'kimi',
      credential: 'https://pod.example/alice/.data/credentials.ttl#kimi',
      models: [
        { id: 'kimi-k2', displayName: 'Kimi K2', modelType: 'chat' },
        { id: 'moonshot-v1-8k', capabilities: ['function_calling'] },
        // 类型与能力一起到达：embedding 模型即使上游没有声明 capabilities，
        // 也必须带着向量模型的标记进列表，否则它就和普通模型无从区分。
        { id: 'text-embedding-3-large', capabilities: ['embedding'], modelType: 'embedding' },
        // 未定义的类型不落进模型行，避免把未知值当成一种模型类型。
        { id: 'ft-mine' },
      ],
      observedAt: '2026-08-06T00:00:00.000Z',
      source: 'kimi:/models',
    })
  })

  it('sends caller-owned OAuth model refresh as authMode plus secret, not an apiKey alias', async () => {
    const authenticatedFetch = vi.fn(async () => new Response(JSON.stringify({
      provider: 'kimi',
      credential: 'credentials.ttl#kimi-oauth',
      models: [{ id: 'kimi-for-coding' }],
      observedAt: '2026-08-09T00:00:00.000Z',
      source: 'kimi:official-subscription:/models',
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
    })

    await client.discoverModels('kimi', {
      credentialId: 'credentials.ttl#kimi-oauth',
      offeringId: 'official-subscription',
      authMode: 'deviceCodeOAuth',
      secret: {
        type: 'oauth',
        accessToken: 'caller-access-token',
      },
    })

    const requestInit = authenticatedFetch.mock.calls[0]![1] as RequestInit
    expect(JSON.parse(String(requestInit.body))).toEqual({
      credentialId: 'credentials.ttl#kimi-oauth',
      offeringId: 'official-subscription',
      authMode: 'deviceCodeOAuth',
      secret: {
        type: 'oauth',
        accessToken: 'caller-access-token',
      },
    })
    expect((JSON.parse(String(requestInit.body)).secret)).not.toHaveProperty('refreshToken')
  })

  it('maps provider fetch failures to the LinX verification messages', async () => {
    const scenarios = [
      { providerStatus: 401, message: '密钥不可用。请检查密钥是否填写正确，或换一个密钥后重试。' },
      { providerStatus: 404, message: '模型服务地址不正确。请检查服务地址后重试。' },
      { providerStatus: 429, message: '请求太频繁。请稍等一会儿再试。' },
      { providerStatus: 503, message: '模型服务暂时没有响应。请稍后重试。' },
    ]
    for (const scenario of scenarios) {
      const authenticatedFetch = vi.fn(async () => new Response(JSON.stringify({
        error: 'provider_models_fetch_failed',
        providerStatus: scenario.providerStatus,
      }), { status: 502, headers: { 'content-type': 'application/json' } }))
      const scoped = createAiConnectionsClient({
        webId: WEB_ID,
        podBaseUrl: POD_BASE,
        authenticatedFetch,
      })
      await expect(scoped.discoverModels('kimi')).rejects.toThrow(scenario.message)
    }
  })

  it('preserves safe upstream model discovery failure details', async () => {
    const authenticatedFetch = vi.fn(async () => new Response(JSON.stringify({
      error: 'provider_models_fetch_failed',
      providerStatus: 403,
      providerMessage: 'API Key 所属分组已停用',
    }), { status: 502, headers: { 'content-type': 'application/json' } }))
    const scoped = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
    })

    await expect(scoped.discoverModels('openai')).rejects.toThrow(
      '密钥不可用。请检查密钥是否填写正确，或换一个密钥后重试。 上游返回：API Key 所属分组已停用',
    )
  })

  it('explains when a custom endpoint is blocked by the server network policy', async () => {
    const authenticatedFetch = vi.fn(async () => new Response(JSON.stringify({
      error: 'unsafe_provider_base_url',
    }), { status: 400, headers: { 'content-type': 'application/json' } }))
    const scoped = createAiConnectionsClient({ webId: WEB_ID, podBaseUrl: POD_BASE, authenticatedFetch })

    await expect(scoped.discoverModels('custom')).rejects.toThrow(
      '该服务地址指向 Xpod 不允许访问的网络，请改用公网 HTTPS 地址。',
    )
  })

  it('surfaces sanitized HTTP 200 provider business errors without marking discovery healthy', async () => {
    const authenticatedFetch = vi.fn(async () => new Response(JSON.stringify({
      error: 'provider_models_response_error',
      message: 'API Key 所属分组已停用',
    }), { status: 502, headers: { 'content-type': 'application/json' } }))
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
    })

    await expect(client.discoverModels('ollama')).rejects.toThrow('API Key 所属分组已停用')
  })

  it.each(['listModels', 'listGatewayModels'] as const)('%s maps only declared Gateway capabilities and context windows', async (method) => {
    const authenticatedFetch = vi.fn(async () => new Response(JSON.stringify({
      data: [
        { id: 'gpt-6', owned_by: 'openai', context_window: 1_050_000, capabilities: { imageInput: true, toolCalls: true, parallelToolCalls: true, reasoningEffort: true, promptCaching: true } },
        { id: 'deepseek-v4-pro', owned_by: 'deepseek', context_window: 1_000_000, capabilities: { reasoningEffort: true } },
        { id: 'kimi-k2.5', owned_by: 'kimi' },
        { id: 'gpt-4.1', owned_by: 'openai', capabilities: { promptCaching: true } },
        { id: 'ft-mine', owned_by: 'openai', custom: true, display_name: 'Mine', modalities: { input: ['text', 'image'] }, custom_capabilities: ['web'] },
        { id: 'text-embedding-3-small', owned_by: 'openai', capabilities: { embedding: true } },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
    })

    const models = await client[method]!()
    expect(models).toEqual([
      { id: 'gpt-6', provider: 'openai', contextWindow: 1_050_000, inputModalities: ['text', 'image'], capabilities: ['image', 'tool_call', 'reasoning'] },
      { id: 'deepseek-v4-pro', provider: 'deepseek', contextWindow: 1_000_000, capabilities: ['reasoning'] },
      { id: 'kimi-k2.5', provider: 'kimi' },
      { id: 'gpt-4.1', provider: 'openai' },
      { id: 'ft-mine', provider: 'openai', custom: true, displayName: 'Mine', inputModalities: ['text', 'image'], capabilities: ['web'] },
      { id: 'text-embedding-3-small', provider: 'openai', capabilities: ['embedding'] },
    ])
  })

  it('preserves explicit image input support and gives declared modalities priority', async () => {
    const authenticatedFetch = vi.fn(async () => new Response(JSON.stringify({ data: [
      { id: 'vision', owned_by: 'openai', capabilities: { imageInput: true } },
      { id: 'text-only', owned_by: 'deepseek', capabilities: { imageInput: false } },
      { id: 'unknown', owned_by: 'kimi' },
      { id: 'explicit', owned_by: 'openai', modalities: { input: ['text', 'audio'] }, capabilities: { imageInput: true } },
    ] }), { headers: { 'content-type': 'application/json' } }))
    const client = createAiConnectionsClient({ webId: WEB_ID, podBaseUrl: POD_BASE, authenticatedFetch })
    const models = await client.listGatewayModels!()
    expect(models.map(({ id, inputModalities }) => ({ id, inputModalities }))).toEqual([
      { id: 'vision', inputModalities: ['text', 'image'] },
      { id: 'text-only', inputModalities: ['text'] },
      { id: 'unknown', inputModalities: undefined },
      { id: 'explicit', inputModalities: ['text', 'audio'] },
    ])
  })

  it('preserves offering and resource identity from gateway model payloads', async () => {
    const authenticatedFetch = vi.fn(async () => new Response(JSON.stringify({
      data: [
        {
          id: 'shared-model',
          provider: 'kimi',
          offeringId: 'official-subscription',
          resourceId: 'urn:model:kimi:official-subscription:shared-model',
        },
        {
          id: 'shared-model',
          provider: 'kimi',
          offeringId: 'api-platform',
          resourceId: 'urn:model:kimi:api-platform:shared-model',
        },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
    })

    await expect(client.listModels()).resolves.toEqual([
      {
        id: 'shared-model',
        provider: 'kimi',
        offeringId: 'official-subscription',
        resourceId: 'urn:model:kimi:official-subscription:shared-model',
      },
      {
        id: 'shared-model',
        provider: 'kimi',
        offeringId: 'api-platform',
        resourceId: 'urn:model:kimi:api-platform:shared-model',
      },
    ])
  })

  it('keeps same-id selected models from separate offerings when provider summaries merge', async () => {
    const authenticatedFetch = vi.fn(async () => new Response(JSON.stringify({
      data: [
        {
          id: 'kimi',
          status: 'available',
          offerings: [{ id: 'token-plan', authModes: ['apiKey'] }],
          credentials: [],
          selectedModels: [{ id: 'shared-model', provider: 'kimi', offeringId: 'token-plan' }],
        },
        {
          id: 'kimi',
          status: 'available',
          offerings: [{ id: 'api-platform', authModes: ['apiKey'] }],
          credentials: [],
          selectedModels: [{ id: 'shared-model', provider: 'kimi', offeringId: 'api-platform' }],
        },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
    })

    const providers = await client.listProviders()

    expect(providers).toHaveLength(1)
    expect(providers[0]?.selectedModels).toEqual([
      { id: 'shared-model', provider: 'kimi', offeringId: 'token-plan' },
      { id: 'shared-model', provider: 'kimi', offeringId: 'api-platform' },
    ])
  })

  it('saves and deletes custom provider models through the management routes', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = []
    const authenticatedFetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(url),
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      })
      return new Response(JSON.stringify({
        data: [{ id: 'ft-a', displayName: 'A', inputModalities: ['image'], capabilities: ['tool_call'] }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch,
    })

    const saved = await client.saveProviderModel('openai', {
      id: 'ft-a',
      displayName: 'A',
      inputModalities: ['image'],
      capabilities: ['tool_call'],
    })
    expect(saved).toEqual([{ id: 'ft-a', displayName: 'A', inputModalities: ['image'], capabilities: ['tool_call'] }])

    const remaining = await client.deleteProviderModel('openai', 'ft-a/latest')
    expect(remaining).toEqual([{ id: 'ft-a', displayName: 'A', inputModalities: ['image'], capabilities: ['tool_call'] }])

    expect(calls).toEqual([
      {
        url: 'https://pod.example/api/ai/gateway/providers/openai/models',
        method: 'POST',
        body: { id: 'ft-a', displayName: 'A', inputModalities: ['image'], capabilities: ['tool_call'] },
      },
      {
        url: `https://pod.example/api/ai/gateway/providers/openai/models/${encodeURIComponent('ft-a/latest')}`,
        method: 'DELETE',
        body: undefined,
      },
    ])
  })
})

describe('Account credential fingerprint and ownership contract', () => {
  const wrapper = 'sk-Y2xpZW50OnNlY3JldA=='
  const resourceOne = 'https://id.example/.account/credentials/one/'
  const resourceTwo = 'https://id.example/.account/credentials/two/'
  const noFetch = () => { throw new Error('no Pod request is expected for Account credential management') }
  const capability = (overrides: Record<string, unknown> = {}) => ({
    create: vi.fn(async () => ({ apiKey: wrapper, clientId: 'client-id-1', resource: resourceOne })),
    list: vi.fn(async () => [{ clientId: 'client-id-1', label: 'client-id-1', resource: resourceOne, webId: WEB_ID }]),
    revoke: vi.fn(async () => undefined),
    ...overrides,
  })

  it('publishes the wrapper digest the native client-config adapter reports, never the Account client id', async () => {
    const home = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xpod-key-fingerprint-'))
    try {
      const credentials = capability()
      const client = createAiConnectionsClient({
        webId: WEB_ID,
        podBaseUrl: POD_BASE,
        authenticatedFetch: noFetch as unknown as typeof fetch,
        clientCredentials: credentials as never,
      })
      const created = await client.createGatewayKey({ name: 'Work laptop' })
      expect(created.record.clientCredentialId).toBe('client-id-1')
      expect(created.record.fingerprint).not.toBe('client-id-1')
      expect(created.record.fingerprint).toMatch(/^[a-f0-9]{64}$/u)

      // Cross the real native adapter: what it reports for the applied wrapper
      // must be exactly the digest the row carries, or the UI comparison lies.
      const adapter = new CodexConfigAdapter({ homeDir: home })
      const plan = await adapter.plan({ endpoint: 'https://pod.example', apiKey: created.plaintext, webId: WEB_ID })
      await adapter.apply(plan)
      const inspection = await adapter.inspect()
      expect(inspection.apiKeyFingerprint).toMatch(/^[a-f0-9]{64}$/u)
      expect(inspection.apiKeyFingerprint).toBe(created.record.fingerprint)
      await adapter.restore(WEB_ID)
    } finally {
      await fs.promises.rm(home, { recursive: true, force: true })
    }
  })

  it('keeps the issued digest testable across a list refresh and never fabricates it on reload', async () => {
    const credentials = capability()
    const options = {
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch: noFetch as unknown as typeof fetch,
      clientCredentials: credentials as never,
    }
    const client = createAiConnectionsClient(options)
    const created = await client.createGatewayKey({ name: 'Work laptop' })
    const digest = created.record.fingerprint
    expect(digest).toMatch(/^[a-f0-9]{64}$/u)

    // The Account list owns no wrapper, so the row's digest is a session
    // observation: refreshing rows must not erase it.
    const refreshed = await client.listGatewayKeys()
    expect(refreshed).toHaveLength(1)
    expect(refreshed[0]).toMatchObject({ id: 'client-id-1', fingerprint: digest, owner: WEB_ID })

    // A reload is a new client with no wrapper: the digest must be absent, not invented.
    const reloaded = createAiConnectionsClient({ ...options, clientCredentials: capability() as never })
    const afterReload = await reloaded.listGatewayKeys()
    expect(afterReload).toHaveLength(1)
    expect(afterReload[0].fingerprint).toBeUndefined()
  })

  it('exposes only the selected WebID credentials and never destroys a foreign one', async () => {
    const list = vi.fn(async () => [
      { clientId: 'mine', label: 'mine', resource: resourceOne, webId: WEB_ID },
      { clientId: 'foreign', label: 'foreign', resource: resourceTwo, webId: 'https://pod.example/bob/profile/card#me' },
      { clientId: 'unknown', label: 'unknown', resource: 'https://id.example/.account/credentials/three/' },
    ])
    const revoke = vi.fn(async () => undefined)
    const client = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: POD_BASE,
      authenticatedFetch: noFetch as unknown as typeof fetch,
      clientCredentials: { create: vi.fn(), list, revoke } as never,
    })
    const listed = await client.listGatewayKeys()
    expect(listed.map((record) => record.id)).toEqual(['mine'])
    expect(listed[0].owner).toBe(WEB_ID)

    await expect(client.deleteGatewayKey('foreign'))
      .rejects.toThrow('账号服务中已找不到该客户端凭据，请刷新后重试。')
    await expect(client.deleteGatewayKey('unknown'))
      .rejects.toThrow('账号服务中已找不到该客户端凭据，请刷新后重试。')
    expect(revoke).not.toHaveBeenCalled()
  })
})

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}
