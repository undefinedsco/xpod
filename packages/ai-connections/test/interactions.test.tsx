// @vitest-environment jsdom
import './setup-jsdom'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { cleanup } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AiConnectionsMain,
  AiConnectionsList,
  AiConnectionsHeader,
  AiCredentialPoolSection,
  AiConnectionsPanel,
  PROVIDERS,
  type AiConnectionsController,
  type AiConnectionsClient,
  type AiGatewayModel,
  type AiProviderSummary,
} from '../src'
import { createMockWebExtensionHost } from '@undefineds.co/extension-sdk/testing'
import { createAiConnectionsController } from '../src/controller'
import { createDefaultProviderRegistry } from '../../../src/api/ai-gateway/providers/ProviderRegistry'
import { catalogOffering, catalogOfferings, catalogProvider, makeCredential } from './fixtures'

const WEB_ID = 'https://pod.example/alice/profile/card#me'

beforeEach(() => {
  vi.spyOn(window, 'open').mockImplementation(() => null)
})

afterEach(() => {
  vi.restoreAllMocks()
  cleanup()
  document.body.innerHTML = '<div id="root"></div>'
})

function client(overrides: Partial<AiConnectionsClient> = {}): AiConnectionsClient {
  return {
    webId: WEB_ID,
    apiBase: 'https://pod.example',
    podBaseUrl: 'https://pod.example/',
    getServiceAccess: vi.fn(async () => ({ status: 'granted' })),
    listProviders: vi.fn(async () => []),
    listModels: vi.fn(async () => []),
    listGatewayKeys: vi.fn(async () => []),
    createGatewayKey: vi.fn(async (input) => ({
      plaintext: 'xpod-key-plaintext',
      record: {
        id: 'gateway-key-1',
        owner: WEB_ID,
        scopes: [],
        createdAt: '2026-08-25T00:00:00.000Z',
        name: input.name,
        maskedHint: '********aintext',
        plaintextAvailable: true,
        appliedTo: input.appliedTo,
      },
    })),
    deleteGatewayKey: vi.fn(async () => undefined),
    beginConnect: vi.fn(async (provider, mode) => ({
      provider,
      mode,
      status: 'pending' as const,
      attemptId: 'attempt-1',
      state: 'state-1',
      signature: 'signature-1',
      authorizationUrl: 'https://provider.example/keys',
    })),
    connectStatus: vi.fn(),
    completeApiKey: vi.fn(async (provider) => ({
      provider,
      mode: 'browserAssistedApiKey' as const,
      status: 'completed' as const,
      credentialId: 'credential-1',
    })),
    pollDevice: vi.fn(),
    disconnect: vi.fn(async () => undefined),
    discoverModels: vi.fn(async (provider) => ({
      provider,
      credential: `${provider}-credential`,
      models: [{ id: `${provider}-model-1`, displayName: `${provider} Model 1` }],
      observedAt: '2026-08-06T00:00:00.000Z',
      source: `${provider}:/models`,
    })),
    saveProviderModel: vi.fn(async (_provider, model) => [model]),
    deleteProviderModel: vi.fn(async () => []),
    createApiKeyCredential: vi.fn(async (provider, input) => ({
      id: `${provider}-key-new`,
      provider,
      offeringId: input.offeringId ?? 'api-platform',
      authMode: 'apiKey',
      label: input.label,
      enabled: true,
      priority: input.priority ?? 10,
      health: 'healthy',
      maskedHint: 'sk-...new',
      baseUrl: input.baseUrl,
      version: 1,
    })),
    createLocalCredential: vi.fn(async (provider, input) => ({
      id: `${provider}-local-new`,
      provider,
      offeringId: input.offeringId ?? 'local',
      authMode: 'local',
      label: input.label,
      enabled: true,
      priority: input.priority ?? 10,
      health: 'healthy',
      baseUrl: input.baseUrl,
      version: 1,
    })),
    updateProviderCredential: vi.fn(async (provider, credentialId, patch) => ({
      id: credentialId,
      provider,
      offeringId: 'api-platform',
      authMode: 'apiKey',
      label: patch.label ?? (credentialId.includes('primary') ? 'Primary renamed' : 'Backup key'),
      enabled: patch.enabled ?? true,
      priority: patch.priority ?? 10,
      health: 'healthy',
      baseUrl: patch.baseUrl,
      version: patch.expectedVersion + 1,
    })),
    deleteProviderCredential: vi.fn(async (provider, credentialId) => ({
      id: credentialId,
      provider,
      offeringId: 'api-platform',
      authMode: 'apiKey',
      enabled: false,
      priority: 10,
      health: 'unknown',
      version: 2,
    })),
    testProviderCredential: vi.fn(async () => ({
      status: 'ok',
      checkedAt: '2026-08-08T00:00:00.000Z',
    })),
    quota: vi.fn(async (provider) => ({
      credential: `${provider}-credential`,
      status: 'unsupported' as const,
      windows: [],
      observedAt: '2026-07-24T00:00:00.000Z',
      expiresAt: '2026-07-24T01:00:00.000Z',
      source: `${provider}:console-only`,
    })),
    saveModelSelection: vi.fn(async () => undefined),
    ...overrides,
  }
}

function openAiApiPlatformProduct(): AiProviderSummary {
  return {
    id: 'openai',
    name: 'OpenAI',
    status: 'available',
    offerings: [{ id: 'api-platform', label: 'API Platform', kind: 'api-platform', authModes: ['apiKey'] }],
    credentials: [{
      id: 'openai-api-key',
      offeringId: 'api-platform',
      authMode: 'apiKey',
      enabled: true,
      priority: 10,
      health: 'healthy',
      version: 1,
    }],
    selectedModels: [],
  }
}

function openCreateConnection(offeringId?: string) {
  if (!screen.queryByRole('dialog', { name: '新建连接' })) {
    fireEvent.click(screen.getByRole('button', { name: '新建 API Key 连接' }))
  }
  const dialog = screen.getByRole('dialog', { name: '新建连接' })
  if (offeringId) expect(dialog.querySelector(`[data-create-offering="${offeringId}"]`)).toBeTruthy()
  return dialog
}

describe('AI Connection settings', () => {
  it('waits for the provider product before opening the API key creation dialog', () => {
    const props = {
      definition: PROVIDERS.find((provider) => provider.id === 'openai')!,
      apiKey: '', busy: false,
      onApiKeyChange: vi.fn(), onBeginApiKey: vi.fn(), onBeginBrowser: vi.fn(),
      onSaveApiKey: vi.fn(), onDisconnect: vi.fn(),
      onCreateApiKeyCredential: vi.fn(async () => undefined),
    }
    const view = render(<AiCredentialPoolSection {...props} status="pending" />)

    const create = screen.getByRole('button', { name: '新建 API Key 连接' })
    expect(create).toHaveProperty('disabled', true)
    fireEvent.click(create)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(props.onBeginApiKey).not.toHaveBeenCalled()

    view.rerender(<AiCredentialPoolSection {...props} status="disconnected" product={catalogProvider('openai')} />)
    expect(screen.getByRole('button', { name: '新建 API Key 连接' })).toHaveProperty('disabled', false)
    fireEvent.click(screen.getByRole('button', { name: '新建 API Key 连接' }))
    const dialog = screen.getByRole('dialog', { name: '新建连接' })
    expect(within(dialog).queryByRole('combobox', { name: '接入方式' })).toBeNull()
    expect(dialog.querySelector('[data-create-offering="api-platform"]')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '高级设置' }))
    expect(within(dialog).getByLabelText('OpenAI Base URL 输入')).toBeTruthy()
    expect(props.onBeginApiKey).not.toHaveBeenCalled()
  })

  it.each(createDefaultProviderRegistry().listProducts().flatMap((product) =>
    product.offerings.map((offering) => ({ providerId: product.id, offeringId: offering.id, offering }))))(
    'dispatches quota and displays its result for configured $providerId / $offeringId',
    async ({ providerId, offeringId, offering }) => {
      const definition = PROVIDERS.find((provider) => provider.id === providerId)!
      const credentialId = `${providerId}-${offeringId}-credential`
      const product: AiProviderSummary = {
        id: definition.id, name: definition.name, status: 'available', selectedModels: [],
        // An available desktop importer/connector can activate an otherwise unavailable subscription.
        offerings: [{ ...offering, lifecycle: 'active' }],
        credentials: [{
          id: credentialId, offeringId,
          authMode: offering.kind === 'oauth-subscription' ? 'oauth' : offering.authModes.includes('local') ? 'local' : 'apiKey',
          enabled: true, priority: 10, health: 'healthy', version: 1,
        }],
      }
      const current = client()
      render(<AiConnectionsPanel client={current} selectedProvider={definition.id} providerProducts={{ [definition.id]: product }} />)

      fireEvent.click(screen.getByRole('button', { name: /^刷新 / }))

      await waitFor(() => expect(current.quota).toHaveBeenCalledWith(definition.id, true, {
        offeringId, credentialId, credentialIri: credentialId,
      }))
      expect(await screen.findByText('当前连接尚未接入额度查询')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: /额度详情$/ }))
      expect(screen.getByText(`来源：${definition.id}:console-only`)).toBeTruthy()
    },
  )

  it('renders a deterministic unavailable state for an authenticated WebID-only host', () => {
    const host = createMockWebExtensionHost({
      solid: {
        session: {
          fetch: vi.fn(async () => new Response('{}')) as unknown as typeof fetch,
          getSnapshot: () => ({ status: 'authenticated' as const, webId: WEB_ID }),
          subscribe: () => () => undefined,
        },
        requireLogin: vi.fn(async () => undefined),
      },
    })
    const controller = createAiConnectionsController(host)

    render(<AiConnectionsMain controller={controller} />)

    expect(screen.getByRole('alert').textContent).toContain('宿主需要先提供已登录的 WebID 和可用的 Pod')
    expect(screen.queryByRole('region', { name: /详情/u })).toBeNull()
  })

  it('uses the typed AI Connections failure copy for expired OAuth attempts', () => {
    const definition = PROVIDERS.find((candidate) => candidate.id === 'kimi')!
    const offering = {
      id: 'official-subscription',
      label: 'Kimi 账号',
      kind: 'official-subscription' as const,
      authModes: ['oauth' as const],
    }

    render(
      <AiCredentialPoolSection
        definition={definition}
        product={{
          id: 'kimi',
          name: 'Kimi',
          status: 'unconfigured',
          offerings: [offering],
          credentials: [],
          selectedModels: [],
        }}
        status="disconnected"
        attempt={{ mode: 'deviceCodeOAuth', provider: 'kimi', status: 'expired', message: 'Kimi 账号登录已过期' }}
        attemptOfferingId={offering.id}
        apiKey=""
        busy={false}
        error={{ offeringId: offering.id, message: 'Kimi 账号登录已过期', authorization: { mode: 'deviceCodeOAuth' } }}
        onApiKeyChange={() => undefined}
        onBeginApiKey={() => undefined}
        onBeginBrowser={() => undefined}
        onSaveApiKey={() => undefined}
        onDisconnect={() => undefined}
        onBeginOffering={() => undefined}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '设备码登录' }))
    expect(screen.getByText('登录未完成')).toBeTruthy()
  })

  it.each(['completed', 'expired'] as const)('keeps ordinary offering errors separate from a previous %s OAuth attempt', (attemptStatus) => {
    const offering = { id: 'subscription', authModes: ['oauth' as const] }
    render(<AiCredentialPoolSection
      definition={PROVIDERS.find((candidate) => candidate.id === 'kimi')!}
      product={{ id: 'kimi', name: 'Kimi', status: 'available', offerings: [offering], credentials: [], selectedModels: [] }}
      status="connected" attempt={{ mode: 'deviceCodeOAuth', provider: 'kimi', status: attemptStatus }}
      attemptOfferingId={offering.id} apiKey="" busy={false}
      error={{ offeringId: offering.id, message: '凭据测试失败' }}
      onApiKeyChange={() => undefined} onBeginApiKey={() => undefined} onBeginBrowser={() => undefined}
      onSaveApiKey={() => undefined} onDisconnect={() => undefined} onBeginOffering={() => undefined}
    />)
    expect(screen.getByText('凭据测试失败')).toBeTruthy()
    expect(screen.queryByText('登录未完成')).toBeNull()
    expect(screen.getByRole('button', { name: '设备码登录' })).toBeTruthy()
  })

  it('describes the current Pod protection accurately before a credential is added', async () => {
    const current = client()
    render(<AiConnectionsPanel client={current} selectedProvider="openai"  />)

    await waitFor(() => expect(current.listModels).toHaveBeenCalled())

    expect(screen.queryByText('接入信息')).toBeNull()
    expect(screen.queryByText('连接凭据保存在当前 Pod，由 Pod 权限保护。')).toBeNull()
    expect(screen.queryByText(/加密保存在当前 Pod/)).toBeNull()
  })
  it('shows one selected Provider without repeating the Applet header or WebID hero', async () => {
    const current = client()
    render(<AiConnectionsPanel client={current} selectedProvider="openai"  />)

    await waitFor(() => expect(current.listModels).toHaveBeenCalled())

    expect(screen.getByRole('heading', { name: 'OpenAI' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'AI Connection' })).toBeNull()
    expect(screen.queryByText(WEB_ID)).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Anthropic' })).toBeNull()
    expect(screen.queryByLabelText(/pod url/i)).toBeNull()
    expect(screen.queryByText(/local|cloud|deployment/i)).toBeNull()
  })

  it('presents browser auth as connected and masks the account label', async () => {
    const current = client({
      listProviders: vi.fn(async () => [{
        provider: 'kimi' as const,
        status: 'connected' as const,
        authMode: 'deviceCodeOAuth',
        accountLabel: 'alice@example.com',
        connect: {
          modes: ['deviceCodeOAuth' as const, 'browserAssistedApiKey' as const],
          configured: true,
        },
      }]),
    })
    render(
      <AiConnectionsPanel
        client={current}
        selectedProvider="kimi"
        providerSummaries={{
          kimi: {
            provider: 'kimi',
            status: 'connected',
            authMode: 'deviceCodeOAuth',
            accountLabel: 'alice@example.com',
            connect: {
              modes: ['deviceCodeOAuth', 'browserAssistedApiKey'],
              configured: true,
            },
          },
        }}
      />,
    )

    expect(await screen.findByText('a***e@example.com')).toBeTruthy()
    expect(screen.queryByText('alice@example.com')).toBeNull()
    expect(screen.getByText('已连接')).toBeTruthy()
    openCreateConnection()
    expect(screen.getByRole('dialog', { name: '新建连接' })).toBeTruthy()
  })

  it('presents an API-key credential as configured', async () => {
    const current = client({
      listProviders: vi.fn(async () => [{
        provider: 'deepseek' as const,
        status: 'connected' as const,
        authMode: 'browserAssistedApiKey',
        connect: {
          modes: ['browserAssistedApiKey' as const],
          configured: true,
        },
      }]),
    })

    render(
      <AiConnectionsPanel
        client={current}
        selectedProvider="deepseek"
        providerSummaries={{
          deepseek: {
            provider: 'deepseek',
            status: 'connected',
            authMode: 'browserAssistedApiKey',
            baseUrl: 'https://proxy.example/v1',
            connect: {
              modes: ['browserAssistedApiKey'],
              configured: true,
            },
          },
        }}
      />,
    )

    expect(await screen.findByText('已配置')).toBeTruthy()
    openCreateConnection()
    await waitFor(() => expect(screen.getByLabelText('DeepSeek Base URL 输入')).toHaveProperty(
      'value',
      'https://proxy.example/v1',
    ))
  })

  it('renders every Provider offering as an independent credential list without tabs', async () => {
    render(
      <AiConnectionsPanel
        client={client()}
        selectedProvider="kimi"
        providerProducts={{
          kimi: {
            id: 'kimi',
            name: 'Kimi',
            status: 'available',
            offerings: [
              {
                id: 'official-subscription',
                label: 'Kimi 账号',
                authModes: ['oauth'],
              },
              {
                id: 'api-platform',
                label: 'API Platform',
                authModes: ['apiKey'],
              },
            ],
            credentials: [{
              id: 'kimi-oauth-primary',
              offeringId: 'official-subscription',
              authMode: 'oauth',
              label: 'alice@example.com',
              enabled: true,
              priority: 10,
              health: 'healthy',
              version: 1,
            }],
            selectedModels: [],
          },
        }}
      />,
    )

    expect(screen.getByRole('group', { name: 'Kimi 账号快捷接入' })).toBeTruthy()
    expect(screen.queryByRole('tab')).toBeNull()
    expect(screen.getByText('a***e@example.com')).toBeTruthy()
    expect(screen.getByRole('button', { name: '新建 API Key 连接' })).toBeTruthy()
    expect(screen.queryByLabelText(/client.?id/i)).toBeNull()
  })

  it('keeps the selected offering fixed while its OAuth attempt is pending', async () => {
    const current = client({
      beginConnect: vi.fn(async () => ({
        mode: 'deviceCodeOAuth' as const,
        status: 'pending' as const,
        provider: 'kimi' as const,
        attemptId: 'attempt-one',
        userCode: 'ABCD-EFGH',
      })),
    })
    render(
      <AiConnectionsPanel
        client={current}
        selectedProvider="kimi"
        openExternal={vi.fn(async () => undefined)}
        providerProducts={{
          kimi: {
            id: 'kimi', name: 'Kimi', status: 'unconfigured', credentials: [], selectedModels: [],
            offerings: [
              { id: 'consumer-subscription', label: 'Consumer Subscription', kind: 'oauth-subscription', authModes: ['oauth'] },
              { id: 'team-subscription', label: 'Team Subscription', kind: 'oauth-subscription', authModes: ['oauth'] },
            ],
          },
        }}
      />,
    )

    const shortcuts = screen.getByRole('group', { name: 'Consumer Subscription快捷接入' })
    fireEvent.click(within(shortcuts).getByRole('button', { name: '设备码登录' }))
    const consumer = await screen.findByRole('group', { name: 'Consumer Subscription接入操作' })

    expect(await within(consumer).findByText('正在连接')).toBeTruthy()
    const team = screen.getByRole('group', { name: 'Team Subscription快捷接入', hidden: true })
    expect(within(team).getByRole('button', { name: '设备码登录', hidden: true })).toHaveProperty('disabled', true)
  })

  it('shows operational metadata and management links for each offering', async () => {
    render(<AiConnectionsPanel client={client()} selectedProvider="openai"  providerProducts={{
      openai: {
        id: 'openai', name: 'OpenAI', status: 'unconfigured', credentials: [], selectedModels: [],
        offerings: [{
          id: 'api-platform', productLabel: 'OpenAI Platform', kind: 'api-platform',
          authModes: ['apiKey'],
          endpoints: [
            { protocol: 'responses', baseUrl: 'https://api.openai.com/v1' },
            { protocol: 'chatCompletions', baseUrl: 'https://api.openai.com/v1' },
          ],
          consoleUrl: 'https://platform.openai.com/api-keys',
          subscriptionUrl: 'https://platform.openai.com/billing',
          quota: { strategy: 'providerApi', url: 'https://platform.openai.com/usage' },
          usagePolicyUrl: 'https://openai.com/policies/usage-policies/',
        }],
      },
    }} />)

    expect(screen.queryByText('接入信息')).toBeNull()
    expect(screen.queryByText('https://api.openai.com/v1')).toBeNull()

  })

  it('renders an unavailable offering with its own entries disabled, never an invented action', async () => {
    const current = client()
    render(<AiConnectionsPanel client={current} selectedProvider="openai"  providerProducts={{
      openai: {
        id: 'openai', name: 'OpenAI', status: 'unconfigured', credentials: [], selectedModels: [],
        offerings: [catalogOffering('openai', 'official-subscription')],
      },
    }} />)

    // The offering declares the browser authorization-code entry alone; it
    // renders disabled because this deployment cannot run it, and no
    // device-code or host-import action exists to render beside it.
    expect(screen.getByRole('button', { name: '浏览器登录' })).toHaveProperty('disabled', true)
    expect(screen.queryByRole('button', { name: '设备码登录' })).toBeNull()
    expect(screen.queryByRole('button', { name: '已有登录态' })).toBeNull()
    expect(screen.queryByRole('button', { name: '登录' })).toBeNull()
    expect(screen.queryByRole('button', { name: '添加 API Key' })).toBeNull()
    expect(screen.queryByRole('button', { name: /配置 API Key/ })).toBeNull()
    expect(current.beginConnect).not.toHaveBeenCalled()
    expect(current.createApiKeyCredential).not.toHaveBeenCalled()
  })

  it('connects Ollama locally without asking for an API key and syncs models', async () => {
    const current = client()
    render(<AiConnectionsPanel client={current} selectedProvider="ollama" providerProducts={{
      ollama: {
        id: 'ollama', name: 'Ollama', status: 'unconfigured', credentials: [], selectedModels: [],
        offerings: catalogOfferings('ollama'),
      },
    }} />)

    expect(screen.queryByRole('button', { name: /API Key/ })).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: '本地服务' }))
    await waitFor(() => expect(current.createLocalCredential).toHaveBeenCalledWith('ollama', {
      authorizationMethodId: 'local-service',
      offeringId: 'local',
      label: 'Local Ollama',
      baseUrl: 'http://localhost:11434/v1',
      priority: 10,
    }))
    await waitFor(() => expect(current.discoverModels).toHaveBeenCalledWith('ollama', expect.objectContaining({
      offeringId: 'local',
      credentialId: 'ollama-local-new',
    })))
  })


  it('renders every authorization method for one offering without duplicating the quota card', async () => {
    const current = client()
    render(<AiConnectionsPanel client={current} selectedProvider="kimi" providerProducts={{
      kimi: {
        id: 'kimi', name: 'Kimi', status: 'unconfigured', credentials: [], selectedModels: [],
        offerings: [catalogOffering('kimi', 'subscription-key', { patch: {
          authModes: ['apiKey', 'deviceCode', 'local'],
          authorizationMethods: [
            { id: 'api-key', authMode: 'apiKey', connectMode: 'browserAssistedApiKey', label: 'API Key', lifecycle: 'active' },
            { id: 'device-code', authMode: 'deviceCode', connectMode: 'deviceCodeOAuth', label: '浏览器登录', lifecycle: 'active' },
            { id: 'local-session-import', authMode: 'local', label: '已有登录态', lifecycle: 'active' },
          ],
          quota: { strategy: 'subscription', url: 'https://kimi.example/usage' },
        } })],
      },
    }} />)

    fireEvent.click(screen.getByRole('button', { name: '已有登录态' }))
    await waitFor(() => expect(current.createLocalCredential).toHaveBeenCalledWith('kimi', {
      authorizationMethodId: 'local-session-import',
      offeringId: 'subscription-key',
      label: 'Token Plan',
      priority: 10,
    }))

    openCreateConnection()
    expect(screen.getByLabelText('Kimi API Key 输入')).toBeTruthy()
    expect(screen.queryByText('剩余额度')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))

    fireEvent.click(screen.getByRole('button', { name: '浏览器登录' }))
    await waitFor(() => expect(current.beginConnect).toHaveBeenCalledWith('kimi', 'deviceCodeOAuth', {
      offeringId: 'subscription-key',
      authorizationMethodId: 'device-code',
    }))
  })

  it('cancels an active device-code attempt from the offering card', async () => {
    const current = client({
      beginConnect: vi.fn(async (provider, mode) => ({
        provider,
        mode,
        status: 'pending' as const,
        attemptId: 'attempt-1',
        state: 'state-1',
        signature: 'signature-1',
        authorizationUrl: 'https://provider.example/device',
        intervalSeconds: 30,
      })),
      cancelConnect: vi.fn(async (provider, attempt) => ({
        provider,
        mode: 'deviceCodeOAuth' as const,
        status: 'cancelled' as const,
        attemptId: attempt.attemptId,
        state: attempt.state,
        signature: attempt.signature,
      })),
      pollDevice: vi.fn(async () => {
        throw new Error('poll should have been cancelled')
      }),
    })
    render(<AiConnectionsPanel client={current} selectedProvider="openai" providerProducts={{
      openai: {
        id: 'openai', name: 'OpenAI', status: 'unconfigured', credentials: [], selectedModels: [],
        offerings: [{
          id: 'official-subscription',
          label: 'OpenAI Subscription',
          lifecycle: 'active',
          authModes: ['deviceCode'],
          authorizationMethods: [
            { id: 'device-code', authMode: 'deviceCode', connectMode: 'deviceCodeOAuth', label: '浏览器登录', lifecycle: 'active' },
          ],
        }],
      },
    }} />)

    fireEvent.click(screen.getByRole('button', { name: '浏览器登录' }))
    expect(await screen.findByText('正在连接')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '取消连接' }))

    await waitFor(() => expect(current.cancelConnect).toHaveBeenCalledWith('openai', {
      mode: 'deviceCodeOAuth',
      attemptId: 'attempt-1',
      state: 'state-1',
      signature: 'signature-1',
    }))
    expect(current.pollDevice).not.toHaveBeenCalled()
  })

  it.each(['deviceCodeOAuth', 'authorizationCodeOAuth'] as const)('preserves %s signed attempt fields across repeated polls and cancellation', async (mode) => {
    const current = client({
      beginConnect: vi.fn(async (provider, mode) => ({
        provider,
        mode,
        status: 'pending' as const,
        attemptId: 'attempt-1',
        state: 'state-1',
        signature: 'signature-1',
        authorizationUrl: 'https://provider.example/device',
        intervalSeconds: 1,
        offeringId: 'official-subscription',
      })),
      cancelConnect: vi.fn(async (provider, attempt) => ({
        provider,
        mode,
        status: 'cancelled' as const,
        attemptId: attempt.attemptId,
        state: attempt.state,
        signature: attempt.signature,
      })),
      pollDevice: vi.fn(async (provider) => ({
        provider, mode, status: 'authorization_pending' as const,
        attemptId: 'attempt-1', intervalSeconds: 1,
      })),
    })
    render(<AiConnectionsPanel client={current} selectedProvider="openai" providerProducts={{
      openai: {
        id: 'openai', name: 'OpenAI', status: 'unconfigured', credentials: [], selectedModels: [],
        offerings: [{
          id: 'official-subscription',
          label: 'OpenAI Subscription',
          lifecycle: 'active',
          authModes: ['deviceCode'],
          authorizationMethods: [
            { id: mode === 'authorizationCodeOAuth' ? 'browser-oauth' : 'device-code', authMode: 'oauth', connectMode: mode, label: '浏览器登录', lifecycle: 'active' },
          ],
        }],
      },
    }} />)

    fireEvent.click(screen.getByRole('button', { name: '浏览器登录' }))
    expect(await screen.findByText('正在连接')).toBeTruthy()
    if (mode === 'authorizationCodeOAuth') {
      expect(screen.getByText('等待网页授权，请在打开的页面完成登录。')).toBeTruthy()
      expect(screen.queryByText(/验证码：/)).toBeNull()
    }
    await waitFor(() => expect(current.pollDevice).toHaveBeenCalledTimes(2), { timeout: 3500 })
    expect(current.pollDevice).toHaveBeenLastCalledWith('openai', expect.objectContaining({
      state: 'state-1', signature: 'signature-1', offeringId: 'official-subscription',
    }))
    fireEvent.click(screen.getByRole('button', { name: '取消连接' }))

    await waitFor(() => expect(current.cancelConnect).toHaveBeenCalledWith('openai', {
      mode,
      attemptId: 'attempt-1',
      state: 'state-1',
      signature: 'signature-1',
      offeringId: 'official-subscription',
    }))
  })

  it('labels OpenAI Subscription honestly as a local-session import', async () => {
    const current = client()
    render(<AiConnectionsPanel client={current} selectedProvider="openai" providerProducts={{
      openai: {
        id: 'openai', name: 'OpenAI', status: 'unconfigured', credentials: [], selectedModels: [],
        offerings: [{
          id: 'official-subscription',
          label: 'OpenAI Subscription',
          productLabel: 'OpenAI',
          kind: 'oauth-subscription',
          lifecycle: 'active',
          authModes: ['local'],
          modelDiscovery: { strategy: 'unsupported', path: '/models', endpointProtocol: 'responses' },
        }],
      },
    }} />)

    expect(screen.queryByRole('button', { name: '登录' })).toBeNull()
    expect(screen.queryByRole('button', { name: /API Key/ })).toBeNull()
    expect(screen.getByTitle('导入当前设备已有登录态，不会发起新的浏览器授权。')).toBeTruthy()
    fireEvent.click(await screen.findByRole('button', { name: '已有登录态' }))
    await waitFor(() => expect(current.createLocalCredential).toHaveBeenCalledWith('openai', {
      authorizationMethodId: 'local-session-import',
      offeringId: 'official-subscription',
      label: 'OpenAI Subscription',
      priority: 10,
    }))
  })

  it('keeps named OAuth accounts distinguishable while masking long email addresses', async () => {
    const current = client()
    render(<AiConnectionsPanel
      client={current}
      selectedProvider="openai"
      providerProducts={{
        openai: catalogProvider('openai', {
          status: 'available',
          credentials: [
            { id: 'astra', label: 'OpenAI astra' },
            { id: 'subscription', label: 'OpenAI subscription' },
            { id: 'email', label: 'alexander@example.com' },
          ].map((credential, index) => makeCredential({
            ...credential,
            offeringId: 'official-subscription',
            authMode: 'oauth',
            health: 'healthy',
            priority: (index + 1) * 10,
          })),
        }),
      }}
    />)

    expect(await screen.findByText('OpenAI astra')).toBeTruthy()
    expect(screen.getByText('OpenAI subscription')).toBeTruthy()
    expect(screen.getByText('ale***er@example.com')).toBeTruthy()
    expect(screen.queryByText('O***a')).toBeNull()
    expect(screen.queryByText('O***n')).toBeNull()
    expect(screen.queryByText('alexander@example.com')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /OpenAI astra.*移除/ }))
    expect(current.disconnect).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '取消删除 OpenAI astra' }))
    expect(current.disconnect).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /OpenAI astra.*移除/ }))
    fireEvent.click(screen.getByRole('button', { name: '确认删除 OpenAI astra' }))
    await waitFor(() => expect(current.disconnect).toHaveBeenCalledWith('openai', 'astra'))
    expect(screen.getByText('OpenAI subscription')).toBeTruthy()
  })

  it('logs out the selected OAuth credential row without showing fake switch actions', async () => {
    const current = client()
    render(
      <AiConnectionsPanel
        client={current}
        selectedProvider="kimi"
        providerProducts={{
          kimi: {
            id: 'kimi',
            name: 'Kimi',
            status: 'available',
            offerings: [{
              id: 'official-subscription',
              label: 'Kimi 账号',
              authModes: ['oauth'],
            }],
            credentials: [
              {
                id: 'kimi-oauth-primary',
                offeringId: 'official-subscription',
                authMode: 'oauth',
                label: 'alice@example.com',
                enabled: true,
                priority: 10,
                health: 'healthy',
                version: 1,
              },
              {
                id: 'kimi-oauth-backup',
                offeringId: 'official-subscription',
                authMode: 'oauth',
                label: 'bob@example.com',
                enabled: true,
                priority: 20,
                health: 'expired',
                version: 1,
              },
            ],
            selectedModels: [],
          },
        }}
      />,
    )

    expect(await screen.findByText('a***e@example.com')).toBeTruthy()
    expect(screen.getByText('b***b@example.com')).toBeTruthy()
    expect(screen.queryByText('切换')).toBeNull()
    expect(screen.queryByText('重新授权')).toBeNull()
    expect(screen.getByRole('button', { name: '设备码登录' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '移除' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /a\*\*\*e@example\.com.*移除/ }))
    fireEvent.click(screen.getByRole('button', { name: '确认删除 a***e@example.com' }))

    await waitFor(() => expect(current.disconnect).toHaveBeenCalledWith('kimi', 'kimi-oauth-primary'))
  })

  it('keeps subscription actions available when imported credentials cannot discover models', async () => {
    const current = client({
      discoverModels: vi.fn(async () => { throw new Error('密钥不可用。请检查密钥是否填写正确，或换一个密钥后重试。') }),
    })
    render(<AiConnectionsPanel client={current} selectedProvider="kimi" providerProducts={{ kimi: {
      id: 'kimi', name: 'Kimi', status: 'unconfigured', credentials: [], selectedModels: [],
      offerings: [{ id: 'subscription', label: 'Kimi 订阅', kind: 'oauth-subscription',
        authModes: ['oauth', 'local'], authorizationMethods: [
          { id: 'oauth', authMode: 'oauth', connectMode: 'deviceCodeOAuth', label: '浏览器登录', lifecycle: 'active' },
          { id: 'local-session-import', authMode: 'local', label: '重新读取订阅', lifecycle: 'active' },
        ] }],
    } }} />)

    fireEvent.click(screen.getByRole('button', { name: '重新读取订阅' }))
    expect(await screen.findByText('订阅已读取，模型获取失败：密钥不可用。请检查密钥是否填写正确，或换一个密钥后重试。')).toBeTruthy()
    expect(screen.queryByText('登录未完成')).toBeNull()
    expect(within(screen.getByLabelText('凭据列表')).getByRole('button', { name: 'Kimi 订阅 移除' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '浏览器登录' })).toBeTruthy()
    const reread = screen.getByRole('button', { name: '重新读取订阅' }) as HTMLButtonElement
    expect(reread.disabled).toBe(false)
    fireEvent.click(reread)
    await waitFor(() => expect(current.createLocalCredential).toHaveBeenCalledTimes(2))
  })

  it('shows an authorization failure when starting OAuth throws before an attempt exists', async () => {
    const current = client({ beginConnect: vi.fn(async () => { throw new Error('授权启动失败') }) })
    render(<AiConnectionsPanel client={current} selectedProvider="kimi" providerProducts={{ kimi: {
      id: 'kimi', name: 'Kimi', status: 'unconfigured', credentials: [], selectedModels: [],
      offerings: [{ id: 'subscription', authModes: ['oauth'] }],
    } }} />)
    fireEvent.click(screen.getByRole('button', { name: '设备码登录' }))
    expect(await screen.findByText('登录未完成')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '重试登录' }))
    await waitFor(() => expect(current.beginConnect).toHaveBeenCalledTimes(2))
  })

  it('does not classify a provider refresh failure after OAuth completion as login failure', async () => {
    const current = client({
      beginConnect: vi.fn(async (provider, mode) => ({ provider, mode, status: 'completed' as const })),
      listProviders: vi.fn(async () => { throw new Error('刷新失败') }),
    })
    render(<AiConnectionsPanel client={current} selectedProvider="kimi" providerProducts={{ kimi: {
      id: 'kimi', name: 'Kimi', status: 'unconfigured', credentials: [], selectedModels: [],
      offerings: [{ id: 'subscription', authModes: ['oauth'] }],
    } }} />)
    fireEvent.click(screen.getByRole('button', { name: '设备码登录' }))
    expect(await screen.findByText('账号已连接，连接信息刷新失败：请求未完成。请确认 Xpod 正在运行且登录仍有效，然后重试。')).toBeTruthy()
    expect(screen.queryByText('登录未完成')).toBeNull()
    expect(await screen.findByRole('button', { name: '设备码登录' })).toBeTruthy()
  })

  it('clears a stale connection failure when the host reports a fresh summary', async () => {
    const current = client({
      beginConnect: vi.fn(async (provider, mode) => ({
        provider, mode, status: 'expired' as const, message: 'Kimi 账号登录已过期',
      })),
    })
    const products = {
      kimi: {
        id: 'kimi' as const, name: 'Kimi', status: 'unconfigured' as const, credentials: [], selectedModels: [],
        offerings: [{ id: 'official-subscription', label: 'Kimi 账号', authModes: ['oauth' as const] }],
      },
    }
    const view = render(<AiConnectionsPanel client={current} selectedProvider="kimi" providerProducts={products}
      providerSummaries={{ kimi: { provider: 'kimi', status: 'disconnected', authMode: 'oauth', connect: { modes: ['oauth'], configured: false } } }} />)

    fireEvent.click(screen.getByRole('button', { name: '设备码登录' }))
    expect(await screen.findByText('连接失败')).toBeTruthy()

    // The host now reports the account as connected: the local failure yields.
    view.rerender(<AiConnectionsPanel client={current} selectedProvider="kimi" providerProducts={products}
      providerSummaries={{ kimi: { provider: 'kimi', status: 'connected', authMode: 'oauth', connect: { modes: ['oauth'], configured: true } } }} />)
    await waitFor(() => expect(screen.queryByText('连接失败')).toBeNull())
  })

  it('keeps a pending attempt through a refresh that only touches another provider', async () => {
    const current = client({
      beginConnect: vi.fn(async (provider, mode) => ({
        provider, mode, status: 'pending' as const, attemptId: 'attempt-1', userCode: 'ABCD-EFGH',
      })),
    })
    const products = {
      kimi: {
        id: 'kimi' as const, name: 'Kimi', status: 'unconfigured' as const, credentials: [], selectedModels: [],
        offerings: [{ id: 'official-subscription', label: 'Kimi 账号', authModes: ['oauth' as const] }],
      },
      openai: {
        id: 'openai' as const, name: 'OpenAI', status: 'unconfigured' as const, credentials: [], selectedModels: [], offerings: [],
      },
    }
    const kimiSummary = { provider: 'kimi' as const, status: 'disconnected' as const, authMode: 'oauth', connect: { modes: ['oauth' as const], configured: false } }
    const view = render(<AiConnectionsPanel client={current} selectedProvider="kimi" providerProducts={products}
      providerSummaries={{ kimi: kimiSummary, openai: { provider: 'openai', status: 'disconnected', authMode: 'apiKey', connect: { modes: ['apiKey'], configured: false } } }} />)

    fireEvent.click(screen.getByRole('button', { name: '设备码登录' }))
    expect(await screen.findByText('连接中')).toBeTruthy()

    // Only the other provider's summary is rebuilt: the pending override stays.
    view.rerender(<AiConnectionsPanel client={current} selectedProvider="kimi" providerProducts={products}
      providerSummaries={{ kimi: kimiSummary, openai: { provider: 'openai', status: 'reauthRequired', authMode: 'apiKey', connect: { modes: ['apiKey'], configured: false } } }} />)
    expect(screen.getByText('连接中')).toBeTruthy()
  })

  it('surfaces recoverable OAuth failures without leaking client configuration fields', async () => {
    const current = client({
      beginConnect: vi.fn(async (provider, mode) => ({
        provider,
        mode,
        status: 'expired' as const,
        message: 'Kimi 账号登录已过期',
      })),
    })

    render(
      <AiConnectionsPanel
        client={current}
        selectedProvider="kimi"
        providerProducts={{
          kimi: {
            id: 'kimi',
            name: 'Kimi',
            status: 'unconfigured',
            offerings: [{
              id: 'official-subscription',
              label: 'Kimi 账号',
              authModes: ['oauth'],
            }],
            credentials: [],
            selectedModels: [],
          },
        }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '设备码登录' }))

    expect(await screen.findByText('Kimi 账号登录已过期')).toBeTruthy()
    expect(screen.getByText('连接失败')).toBeTruthy()
    expect(screen.queryByLabelText(/client.?id/i)).toBeNull()
    expect(screen.queryByText('剩余额度')).toBeNull()
    expect(screen.queryByRole('button', { name: /^刷新 .*额度$/ })).toBeNull()
  })

  it('renders an unavailable OAuth deployment as an offering-scoped product state', async () => {
    const internalMessage = 'Requires an Xpod/Moonshot-issued device-code OAuth client id; do not reuse the official Kimi CLI client id.'
    const current = client({
      beginConnect: vi.fn(async (provider, mode) => ({
        provider,
        mode,
        status: 'unsupported' as const,
        message: internalMessage,
      })),
    })

    render(
      <AiConnectionsPanel
        client={current}
        selectedProvider="kimi"
        providerProducts={{
          kimi: {
            id: 'kimi',
            name: 'Kimi',
            status: 'unconfigured',
            offerings: [
              {
                id: 'official-subscription',
                label: 'Kimi 账号',
                kind: 'oauth-subscription',
                authModes: ['oauth'],
              },
              {
                id: 'subscription-key',
                label: 'Token Plan',
                kind: 'token-plan',
                authModes: ['apiKey'],
                endpoints: [{ protocol: 'chatCompletions', baseUrl: 'https://api.kimi.com/coding/v1' }],
              },
              {
                id: 'api-platform',
                label: 'API Platform',
                kind: 'api-platform',
                authModes: ['apiKey'],
                endpoints: [{ protocol: 'chatCompletions', baseUrl: 'https://api.moonshot.ai/v1' }],
              },
            ],
            credentials: [],
            selectedModels: [],
          },
        }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '设备码登录' }))

    expect(await screen.findByText('当前部署未启用账号授权')).toBeTruthy()
    expect(screen.queryByText('登录未完成')).toBeNull()
    expect(document.body.textContent).not.toContain(internalMessage)
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }))
    const apiDialog = openCreateConnection('api-platform')
    expect(within(apiDialog.querySelector('[data-create-offering="api-platform"]') as HTMLElement).getByLabelText('Kimi API Key 输入')).toBeTruthy()
  })

  it.each(createDefaultProviderRegistry().listProducts().find((product) => product.id === 'bailian')!.offerings)(
    'uses one API key entry point and saves the selected Bailian offering $id',
    async (offering) => {
      const product: AiProviderSummary = {
        ...createDefaultProviderRegistry().listProducts().find((product) => product.id === 'bailian')!,
        status: 'available',
        credentials: [{
          id: 'existing-key', offeringId: offering.id, authMode: 'apiKey',
          enabled: true, priority: 20, health: 'healthy', version: 1,
        }, {
          id: 'other-offering-key', offeringId: offering.id === 'pay-as-you-go' ? 'token-plan' : 'pay-as-you-go',
          authMode: 'apiKey', enabled: true, priority: 90, health: 'healthy', version: 1,
        }],
        selectedModels: [],
      }
      const current = client()
      render(<AiConnectionsPanel client={current} selectedProvider="bailian" providerProducts={{ bailian: product }} />)

      expect(screen.getAllByRole('button', { name: '新建 API Key 连接' })).toHaveLength(1)
      expect(screen.queryByRole('combobox', { name: '百炼 套餐 / 区域' })).toBeNull()
      openCreateConnection()
      const dialog = screen.getByRole('dialog', { name: '新建连接' })
      expect(within(dialog).queryByRole('combobox', { name: '接入方式' })).toBeNull()
      expect(Array.from(dialog.querySelectorAll('[data-create-offering]')).map((item) => item.getAttribute('data-create-offering')))
        .toEqual(product.offerings.map((item) => item.id))
      const form = within(dialog.querySelector(`[data-create-offering="${offering.id}"]`) as HTMLElement)
      fireEvent.change(form.getByLabelText('百炼 API Key 输入'), { target: { value: 'sk-selected-plan' } })
      fireEvent.click(form.getByRole('button', { name: '高级设置' }))
      expect(form.getByLabelText('百炼 Base URL 输入').getAttribute('placeholder'))
        .toBe(offering.endpoints?.find((endpoint) => endpoint.protocol === 'chatCompletions')?.baseUrl)
      fireEvent.click(form.getByRole('button', { name: '保存 百炼 API Key' }))

      await waitFor(() => expect(current.createApiKeyCredential).toHaveBeenCalledWith('bailian', {
        offeringId: offering.id, apiKey: 'sk-selected-plan', label: undefined, baseUrl: undefined, priority: 30,
      }))
      expect(current.updateProviderCredential).not.toHaveBeenCalled()
      await waitFor(() => expect(current.discoverModels).toHaveBeenCalledWith('bailian', {
        offeringId: offering.id, credentialId: 'bailian-key-new',
      }))
    },
  )

  it('edits an existing key from another offering without changing its offering', async () => {
    const product: AiProviderSummary = {
      ...createDefaultProviderRegistry().listProducts().find((product) => product.id === 'bailian')!,
      status: 'available',
      credentials: [{
        id: 'team-key', offeringId: 'token-plan-team', authMode: 'apiKey', label: 'Team key',
        enabled: true, priority: 20, health: 'healthy', version: 3,
      }],
      selectedModels: [],
    }
    const credential = product.credentials[0]!
    const current = client({
      updateProviderCredential: vi.fn(async (_provider, _id, patch) => ({
        ...credential, ...patch, provider: 'bailian', version: patch.expectedVersion + 1,
      })),
    })
    render(<AiConnectionsPanel client={current} selectedProvider="bailian" providerProducts={{ bailian: product }} />)

    expect(screen.getAllByRole('button', { name: '新建 API Key 连接' })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '编辑 Team key' }))
    expect(screen.queryByRole('combobox', { name: '百炼 套餐 / 区域' })).toBeNull()
    fireEvent.change(screen.getByLabelText('百炼 API Key 标签'), { target: { value: 'Team renamed' } })
    fireEvent.click(screen.getByRole('button', { name: '保存凭证' }))

    await waitFor(() => expect(current.updateProviderCredential).toHaveBeenCalledWith('bailian', 'team-key', {
      expectedVersion: 3, label: 'Team renamed', baseUrl: undefined,
    }))
    expect(current.createApiKeyCredential).not.toHaveBeenCalled()
    await waitFor(() => expect(current.discoverModels).toHaveBeenCalledWith('bailian', {
      offeringId: 'token-plan-team', credentialId: 'team-key',
    }))
    expect(await screen.findByText('Team renamed')).toBeTruthy()
  })

  it('creates a token-plan credential with only its key and offering endpoint visible', async () => {
    const current = client()
    render(
      <AiConnectionsPanel
        client={current}
        selectedProvider="bailian"
        providerProducts={{
          bailian: {
            id: 'bailian',
            name: '百炼',
            status: 'unconfigured',
            offerings: [{
              id: 'token-plan',
              label: 'Token Plan Personal',
              kind: 'token-plan',
              authModes: ['apiKey'],
              endpoints: [{
                protocol: 'chatCompletions',
                baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
              }],
              modelDiscovery: {
                strategy: 'openaiCompatible',
                path: '/models',
                endpointProtocol: 'chatCompletions',
              },
            }],
            credentials: [],
            selectedModels: [],
          },
        }}
      />,
    )

    expect(screen.queryByText('token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1')).toBeNull()
    openCreateConnection()

    const keyInput = await screen.findByLabelText('百炼 API Key 输入')
    expect(keyInput).toHaveProperty('type', 'password')
    expect(keyInput.getAttribute('autocomplete')).toBe('new-password')
    expect(keyInput.getAttribute('data-lpignore')).toBe('true')
    expect(screen.queryByRole('combobox', { name: '百炼 套餐 / 区域' })).toBeNull()
    expect(screen.queryByLabelText('百炼 API Key 标签')).toBeNull()
    expect(screen.queryByLabelText('百炼 Base URL 输入')).toBeNull()

    fireEvent.change(keyInput, { target: { value: 'sk-token-plan-secret' } })
    fireEvent.click(await screen.findByRole('button', { name: '保存 百炼 API Key' }))

    await waitFor(() => expect(current.createApiKeyCredential).toHaveBeenCalledWith('bailian', {
      offeringId: 'token-plan',
      apiKey: 'sk-token-plan-secret',
      label: undefined,
      baseUrl: undefined,
      priority: 10,
    }))
  })

  it('queries and renders quota independently inside each offering item', async () => {
    const quota = vi.fn(async (_provider, _refresh, input) => ({
      credential: input?.credentialId ?? 'missing',
      status: 'available' as const,
      balance: input?.offeringId === 'pay-as-you-go' ? 42 : undefined,
      windows: input?.offeringId === 'token-plan'
        ? [{ name: 'weekly', limit: 100, remaining: 75 }]
        : [],
      observedAt: '2026-08-10T00:00:00.000Z',
      expiresAt: '2026-08-10T01:00:00.000Z',
      source: `bailian:${String(input?.offeringId)}`,
    }))
    const current = client({ quota })
    render(
      <AiConnectionsPanel
        client={current}
        selectedProvider="bailian"
        providerProducts={{
          bailian: {
            id: 'bailian',
            name: '百炼',
            status: 'available',
            offerings: [
              { id: 'pay-as-you-go', label: 'PAYG', kind: 'api-platform', authModes: ['apiKey'] },
              { id: 'token-plan', label: 'Token Plan', kind: 'token-plan', authModes: ['apiKey'] },
            ],
            credentials: [
              { id: 'payg-key', offeringId: 'pay-as-you-go', authMode: 'apiKey', enabled: true, priority: 10, health: 'healthy', maskedHint: 'sk-...payg', version: 1 },
              { id: 'token-key', offeringId: 'token-plan', authMode: 'apiKey', enabled: true, priority: 10, health: 'healthy', maskedHint: 'sk-...plan', version: 1 },
            ],
            selectedModels: [],
          },
        }}
      />,
    )

    fireEvent.click(await screen.findByRole('button', { name: '刷新 百炼 PAYG API Key · sk-...payg额度' }))
    await waitFor(() => expect(quota).toHaveBeenCalledWith('bailian', true, {
      offeringId: 'pay-as-you-go',
      credentialId: 'payg-key',
      credentialIri: 'payg-key',
    }))

    fireEvent.click(screen.getByRole('button', { name: '刷新 百炼 Token Plan API Key · sk-...plan额度' }))
    await waitFor(() => expect(quota).toHaveBeenCalledWith('bailian', true, {
      offeringId: 'token-plan',
      credentialId: 'token-key',
      credentialIri: 'token-key',
    }))

    const paygItem = screen.getByRole('group', { name: 'API Key · sk-...payg额度' })
    const tokenItem = screen.getByRole('group', { name: 'API Key · sk-...plan额度' })
    expect(await within(paygItem).findByText('余额：42')).toBeTruthy()
    expect(await within(tokenItem).findByText('周限制 · 剩余 75%')).toBeTruthy()
    expect(within(paygItem).queryByText(/周限制/)).toBeNull()
    fireEvent.click(within(paygItem).getByRole('button', { name: /额度详情$/ }))
    expect(within(screen.getByRole('dialog')).getByText('来源：bailian:pay-as-you-go')).toBeTruthy()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }))
    fireEvent.click(within(tokenItem).getByRole('button', { name: /额度详情$/ }))
    expect(within(screen.getByRole('dialog')).getByText('周限制')).toBeTruthy()
    expect(within(screen.getByRole('dialog')).getByText('来源：bailian:token-plan')).toBeTruthy()

  })

  it('retains existing models and reports partial discovery without marking them unavailable', async () => {
    const product = openAiApiPlatformProduct()
    const existing = { id: 'retained-model', displayName: 'Retained model', provider: 'openai' as const, availability: 'available' as const }
    product.selectedModels = [existing]
    const discoverModels = vi.fn(async () => ({ provider: 'openai' as const, credential: 'primary',
      complete: false, models: [{ id: 'new-model', displayName: 'New model' }], observedAt: '', source: 'test' }))
    render(<AiConnectionsPanel client={client({ listModels: vi.fn(async () => [existing]), discoverModels })}
      selectedProvider="openai" providerProducts={{ openai: product }} />)
    fireEvent.click(await screen.findByRole('button', { name: '刷新模型' }))
    expect(await screen.findByText('部分连接同步失败，已保留原有模型目录，可稍后重试。')).toBeTruthy()
    expect(screen.getByText('Retained model')).toBeTruthy()
    expect(screen.getByText(/已失效 0/)).toBeTruthy()
  })

  it('refreshes all enabled credentials independently and retries only the failed row', async () => {
    let finishPrimary!: (value: Awaited<ReturnType<AiConnectionsClient['quota']>>) => void
    const quota = vi.fn((_provider, _refresh, input) => input.credentialId === 'primary'
      ? new Promise<Awaited<ReturnType<AiConnectionsClient['quota']>>>((resolve) => { finishPrimary = resolve })
      : Promise.reject(new Error('backup unavailable')))
    const product = openAiApiPlatformProduct()
    product.credentials = ['primary', 'backup', 'paused'].map((id, priority) => ({
      ...product.credentials[0], id, label: id, priority, enabled: id !== 'paused',
    }))
    render(<AiConnectionsPanel client={client({ quota })} selectedProvider="openai" providerProducts={{ openai: product }} />)
    fireEvent.click(screen.getByRole('button', { name: '刷新全部 OpenAI额度' }))
    await waitFor(() => expect(quota).toHaveBeenCalledTimes(2))
    expect(quota.mock.calls.map((call) => call[2].credentialId)).toEqual(['primary', 'backup'])
    expect(await within(screen.getByRole('group', { name: 'backup额度' })).findByRole('alert')).toBeTruthy()
    finishPrimary({ credential: 'primary', status: 'available', balance: 42, windows: [],
      observedAt: '2026-08-10T00:00:00Z', expiresAt: '2026-08-10T01:00:00Z', source: 'primary' })
    expect(await screen.findByText('余额：42')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '刷新 OpenAI API Platform backup额度' }))
    await waitFor(() => expect(quota).toHaveBeenCalledTimes(3))
    expect(quota.mock.calls[2][2].credentialId).toBe('backup')
    expect(screen.getByText('余额：42')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'primary额度详情' }).getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('dialog')).toBeNull()
    cleanup()
    render(<AiConnectionsPanel client={client({ quota })} selectedProvider="openai" providerProducts={{ openai: product }} />)
    expect(screen.queryByText('余额：42')).toBeNull()
    expect(quota).toHaveBeenCalledTimes(3)
  })

  it('does not relabel cached quota after the active credential changes within an offering', () => {
    const definition = PROVIDERS.find((provider) => provider.id === 'openai')!

    render(
      <AiCredentialPoolSection
        definition={definition}
        product={{
          id: 'openai',
          name: 'OpenAI',
          status: 'available',
          offerings: [{ id: 'api-platform', label: 'API Platform', kind: 'api-platform', authModes: ['apiKey'] }],
          credentials: [
            { id: 'primary-key', offeringId: 'api-platform', authMode: 'apiKey', label: 'Primary key', enabled: false, priority: 10, health: 'healthy', version: 1 },
            { id: 'backup-key', offeringId: 'api-platform', authMode: 'apiKey', label: 'Backup key', enabled: true, priority: 20, health: 'healthy', version: 1 },
          ],
          selectedModels: [],
        }}
        status="connected"
        apiKey=""
        busy={false}
        quotas={{
          'primary-key': {
            credentialId: 'primary-key',
            busy: false,
            quota: {
              credential: 'primary-key',
              status: 'available',
              balance: 99,
              windows: [],
              observedAt: '2026-08-10T00:00:00.000Z',
              expiresAt: '2026-08-10T01:00:00.000Z',
              source: 'openai:primary-key',
            },
          },
        }}
        onApiKeyChange={() => undefined}
        onBeginApiKey={() => undefined}
        onBeginBrowser={() => undefined}
        onSaveApiKey={() => undefined}
        onDisconnect={() => undefined}
      />,
    )

    expect(screen.getByText('Backup key')).toBeTruthy()
    expect(screen.getByText('尚未检查')).toBeTruthy()
    expect(within(screen.getByRole('group', { name: 'Primary key额度' })).getByText('余额：99')).toBeTruthy()
    expect(within(screen.getByRole('group', { name: 'Backup key额度' })).queryByText('余额：99')).toBeNull()
  })

  it('keeps Kimi subscription, Token Plan, and API Platform endpoints and quota results separate', async () => {
    const quota = vi.fn(async (_provider, _refresh, input) => ({
      credential: input?.credentialId ?? 'missing',
      status: 'available' as const,
      windows: input?.offeringId === 'api-platform'
        ? [{ name: 'available_balance', remaining: 12.5, currency: 'CNY' }]
        : [
            { name: 'five-hour', limit: 50, remaining: 40, resetsAt: '2026-08-10T15:00:00.000Z' },
            { name: 'weekly', limit: 100, remaining: 60, resetsAt: '2026-08-16T00:00:00.000Z' },
          ],
      observedAt: '2026-08-10T10:00:00.000Z',
      expiresAt: '2026-08-10T10:05:00.000Z',
      source: input?.offeringId === 'api-platform' ? 'kimi:/v1/users/me/balance' : 'kimi-code:/usages',
    }))
    render(
      <AiConnectionsPanel
        client={client({ quota })}
        selectedProvider="kimi"
        providerProducts={{
          kimi: {
            id: 'kimi',
            name: 'Kimi',
            status: 'available',
            offerings: [
              {
                id: 'official-subscription', label: 'Official Subscription', kind: 'oauth-subscription', authModes: ['oauth'],
                endpoints: [
                  { protocol: 'chatCompletions', baseUrl: 'https://api.kimi.com/coding/v1' },
                  { protocol: 'anthropic', baseUrl: 'https://api.kimi.com/coding/' },
                ],
              },
              {
                id: 'subscription-key', label: 'Token Plan', kind: 'token-plan', authModes: ['apiKey'],
                endpoints: [
                  { protocol: 'chatCompletions', baseUrl: 'https://api.kimi.com/coding/v1' },
                  { protocol: 'anthropic', baseUrl: 'https://api.kimi.com/coding/' },
                ],
              },
              {
                id: 'api-platform', label: 'API Platform', kind: 'api-platform', authModes: ['apiKey'],
                endpoints: [{ protocol: 'chatCompletions', baseUrl: 'https://api.moonshot.ai/v1' }],
              },
            ],
            credentials: [
              { id: 'kimi-oauth', offeringId: 'official-subscription', authMode: 'deviceCode', enabled: true, priority: 10, health: 'healthy', version: 1 },
              { id: 'kimi-plan', offeringId: 'subscription-key', authMode: 'apiKey', enabled: true, priority: 10, health: 'healthy', maskedHint: 'sk-kimi-...plan', version: 1 },
              { id: 'kimi-platform', offeringId: 'api-platform', authMode: 'apiKey', enabled: true, priority: 10, health: 'healthy', maskedHint: 'sk-...platform', version: 1 },
            ],
            selectedModels: [],
          },
        }}
      />,
    )

    expect(screen.queryByText('接入信息')).toBeNull()
    expect(screen.queryByText('api.kimi.com/coding/v1')).toBeNull()

    const tokenQuota = screen.getByRole('group', { name: 'API Key · sk-kimi-...plan额度' })
    const apiQuota = screen.getByRole('group', { name: 'API Key · sk-...platform额度' })
    fireEvent.click(within(tokenQuota).getByRole('button', { name: /^刷新 / }))
    expect(await within(tokenQuota).findByText('5 小时限制 · 剩余 80%')).toBeTruthy()
    expect(within(tokenQuota).getByText('周限制 · 剩余 60%')).toBeTruthy()
    expect(within(apiQuota).queryByText(/5 小时限制/)).toBeNull()

    fireEvent.click(within(apiQuota).getByRole('button', { name: /^刷新 / }))
    expect(await within(apiQuota).findByText('可用余额 · 剩余 12.5 CNY')).toBeTruthy()
    expect(quota).toHaveBeenCalledWith('kimi', true, {
      offeringId: 'subscription-key', credentialId: 'kimi-plan', credentialIri: 'kimi-plan',
    })
    expect(quota).toHaveBeenCalledWith('kimi', true, {
      offeringId: 'api-platform', credentialId: 'kimi-platform', credentialIri: 'kimi-platform',
    })
  })

  it('renders multiple API key credentials as a pool without exposing raw key material', async () => {
    render(
      <AiConnectionsPanel
        client={client()}
        selectedProvider="openai"
        providerProducts={{
          openai: {
            id: 'openai',
            name: 'OpenAI',
            status: 'available',
            offerings: [{
              id: 'api-platform',
              label: 'API Key',
              authModes: ['apiKey'],
            }],
            credentials: [
              {
                id: 'openai-key-primary',
                offeringId: 'api-platform',
                authMode: 'apiKey',
                label: 'Primary key',
                enabled: true,
                priority: 10,
                health: 'healthy',
                maskedHint: 'sk-...prod',
                version: 1,
              },
              {
                id: 'openai-key-backup',
                offeringId: 'api-platform',
                authMode: 'apiKey',
                label: 'Backup key',
                enabled: false,
                priority: 20,
                health: 'unknown',
                maskedHint: 'sk-...back',
                version: 1,
              },
            ],
            selectedModels: [],
          },
        }}
      />,
    )

    expect(await screen.findByText('Primary key')).toBeTruthy()
    expect(screen.getByText('Backup key')).toBeTruthy()
    expect(screen.getByText('sk-...prod')).toBeTruthy()
    expect(screen.getByLabelText('已启用 · 有效')).toBeTruthy()
    expect(screen.getByLabelText('已停用 · 未验证')).toBeTruthy()
    expect(screen.getByRole('button', { name: '停用 Primary key' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '启用 Backup key' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '测试连接 Primary key' })).toBeTruthy()
    expect(screen.getByText('Backup key').closest('[data-credential-state]')?.getAttribute('data-credential-state')).toBe('disabled')
    expect(document.body.textContent).not.toContain('sk-provider-secret')
  })

  it('adds a second API key without replacing the existing credential', async () => {
    const current = client()
    render(
      <AiConnectionsPanel
        client={current}
        selectedProvider="openai"
        providerProducts={{
          openai: {
            id: 'openai',
            name: 'OpenAI',
            status: 'available',
            offerings: [{ id: 'api-platform', label: 'API Platform', authModes: ['apiKey'] }],
            credentials: [{
              id: 'openai-key-primary',
              offeringId: 'api-platform',
              authMode: 'apiKey',
              label: 'Primary key',
              enabled: true,
              priority: 10,
              health: 'healthy',
              maskedHint: 'sk-...prod',
              version: 1,
            }],
            selectedModels: [],
          },
        }}
      />,
    )

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByLabelText('OpenAI API Key 输入')).toBeNull()
    openCreateConnection()
    fireEvent.change(screen.getByLabelText('OpenAI API Key 输入'), { target: { value: 'sk-work-secret' } })
    fireEvent.click(screen.getByRole('button', { name: '高级设置' }))
    fireEvent.change(screen.getByLabelText('OpenAI Base URL 输入'), { target: { value: 'https://proxy.example/v1' } })
    fireEvent.click(screen.getByRole('button', { name: '保存 OpenAI API Key' }))

    await waitFor(() => expect(current.createApiKeyCredential).toHaveBeenCalledWith('openai', {
      offeringId: 'api-platform',
      apiKey: 'sk-work-secret',
      label: undefined,
      baseUrl: 'https://proxy.example/v1',
      priority: 20,
    }))
    await waitFor(() => expect(current.discoverModels).toHaveBeenCalledWith('openai', {
      offeringId: 'api-platform',
      credentialId: 'openai-key-new',
    }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByText('Primary key')).toBeTruthy()
    expect(await screen.findByText('API Key · sk-...new')).toBeTruthy()
    expect(await screen.findByText('openai Model 1')).toBeTruthy()
    expect(document.body.textContent).not.toContain('sk-work-secret')
  })

  it('keeps credential form values available for correction when the Pod write fails', async () => {
    const current = client({
      createApiKeyCredential: vi.fn(async () => {
        throw new Error('Pod write rejected')
      }),
    })
    render(
      <AiConnectionsPanel
        client={current}
        selectedProvider="openai"
        providerProducts={{
          openai: {
            id: 'openai', name: 'OpenAI', status: 'unconfigured',
            offerings: [{ id: 'api-platform', label: 'API Platform', authModes: ['apiKey'] }],
            credentials: [], selectedModels: [],
          },
        }}
      />,
    )

    openCreateConnection()
    fireEvent.change(screen.getByLabelText('OpenAI API Key 输入'), { target: { value: 'sk-correct-me' } })
    fireEvent.click(screen.getByRole('button', { name: '保存 OpenAI API Key' }))

    expect(await screen.findAllByText('请求未完成。请确认 Xpod 正在运行且登录仍有效，然后重试。')).not.toHaveLength(0)
    expect(screen.getByRole('dialog', { name: '新建连接' })).toBeTruthy()
    expect((screen.getByLabelText('OpenAI API Key 输入') as HTMLInputElement).value).toBe('sk-correct-me')
    expect(screen.getByRole('button', { name: '保存 OpenAI API Key' })).toBeTruthy()
  })

  it('creates and edits a credential proxy without conflating it with Base URL', async () => {
    const current = client({
      createApiKeyCredential: vi.fn(async (provider, input) => ({
        id: `${provider}-proxy-key`,
        provider,
        offeringId: input.offeringId ?? 'api-platform',
        authMode: 'apiKey' as const,
        label: input.label,
        enabled: true,
        priority: input.priority ?? 10,
        health: 'healthy' as const,
        maskedHint: 'id-...cret',
        baseUrl: input.baseUrl,
        proxyUrl: input.proxyUrl,
        version: 1,
      })),
      updateProviderCredential: vi.fn(async (provider, credentialId, input) => ({
        id: credentialId,
        provider,
        offeringId: 'api-platform',
        authMode: 'apiKey' as const,
        label: 'Proxy key',
        enabled: true,
        priority: 10,
        health: 'healthy' as const,
        maskedHint: 'id-...cret',
        baseUrl: input.baseUrl ?? 'https://api.openai.com/v1',
        proxyUrl: input.proxyUrl,
        version: input.expectedVersion + 1,
      })),
    })
    render(
      <AiConnectionsPanel
        client={current}
        selectedProvider="openai"
        providerProducts={{
          openai: {
            id: 'openai', name: 'OpenAI', status: 'available',
            offerings: [{ id: 'api-platform', label: 'API Platform', authModes: ['apiKey'] }],
            credentials: [], selectedModels: [],
          },
        }}
      />,
    )

    openCreateConnection()
    fireEvent.change(screen.getByLabelText('OpenAI API Key 输入'), { target: { value: 'id.secret-key' } })
    fireEvent.click(screen.getByRole('button', { name: '高级设置' }))
    fireEvent.change(screen.getByLabelText('OpenAI Base URL 输入'), { target: { value: 'https://api.openai.com/v1' } })
    fireEvent.change(screen.getByLabelText('OpenAI Proxy URL 输入'), { target: { value: 'https://proxy.example:8443' } })
    fireEvent.click(screen.getByRole('button', { name: '保存 OpenAI API Key' }))

    await waitFor(() => expect(current.createApiKeyCredential).toHaveBeenCalledWith('openai', {
      offeringId: 'api-platform',
      apiKey: 'id.secret-key',
      label: undefined,
      baseUrl: 'https://api.openai.com/v1',
      proxyUrl: 'https://proxy.example:8443',
      priority: 10,
    }))
    expect(await screen.findByText('API Key · id-...cret')).toBeTruthy()
    expect(screen.queryByText('password')).toBeNull()
  })

  it('opens the custom Provider form from the list header and normalizes a bare OpenAI-compatible base URL', async () => {
    const current = client()
    const controller = {
      client: current,
      searchQuery: '',
      setSearchQuery: vi.fn(),
      selectProvider: vi.fn(),
      loadProviders: vi.fn(async () => undefined),
      subscribe: vi.fn(() => () => undefined),
      watchPageTables: vi.fn(() => () => undefined),
      cancelProviderLoads: () => undefined,
    } as unknown as AiConnectionsController

    render(<AiConnectionsHeader controller={controller} />)

    fireEvent.click(screen.getByRole('button', { name: '添加 AI Connection' }))
    expect(screen.getByRole('dialog', { name: '添加自定义服务商' })).toBeTruthy()

    fireEvent.change(screen.getByLabelText('Provider 名称'), { target: { value: 'timicc' } })
    fireEvent.change(screen.getByLabelText('兼容协议'), { target: { value: 'openai' } })
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'https://timicc.com' } })
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'sk-custom-secret' } })
    fireEvent.click(screen.getByRole('button', { name: '保存自定义服务商' }))

    await waitFor(() => expect(current.createApiKeyCredential).toHaveBeenCalledWith('custom', {
      offeringId: 'openai-compatible',
      apiKey: 'sk-custom-secret',
      label: 'timicc',
      baseUrl: 'https://timicc.com/v1',
      priority: 10,
      compatibility: 'openai',
    }))
    await waitFor(() => expect(current.discoverModels).toHaveBeenCalledWith('custom', {
      offeringId: 'openai-compatible',
      credentialId: 'custom-key-new',
      compatibility: 'openai',
    }))
    expect(controller.selectProvider).toHaveBeenCalledWith('custom', 'custom-key-new')
    expect(controller.loadProviders).toHaveBeenCalled()
    expect(document.body.textContent).not.toContain('sk-custom-secret')
  })

  it('renders each custom credential as an independent provider item', () => {
    const controller = {
      selectedProvider: 'custom',
      selectedCredentialId: 'custom-two',
      searchQuery: '',
      providerStates: { custom: 'configured' },
      providerSummaries: {
        custom: {
          id: 'custom', name: 'Custom', status: 'available', offerings: [], selectedModels: [],
          credentials: [
            { id: 'custom-one', offeringId: 'openai-compatible', authMode: 'apiKey', label: 'timicc', enabled: true, priority: 10, health: 'healthy', version: 1 },
            { id: 'custom-two', offeringId: 'openai-compatible', authMode: 'apiKey', label: '备用接口', enabled: true, priority: 20, health: 'healthy', version: 1 },
          ],
        },
      },
      subscribe: vi.fn(() => () => undefined),
      selectProvider: vi.fn(),
      cancelProviderLoads: () => undefined,
    } as unknown as AiConnectionsController

    render(<AiConnectionsList controller={controller} />)

    expect(screen.getByRole('option', { name: /timicc/u })).toBeTruthy()
    expect(screen.getByRole('option', { name: /备用接口/u }).getAttribute('aria-selected')).toBe('true')
    fireEvent.click(screen.getByRole('option', { name: /timicc/u }))
    expect(controller.selectProvider).toHaveBeenCalledWith('custom', 'custom-one')
  })

  it('does not leak legacy or sibling models into a selected custom provider instance', async () => {
    const current = client({
      listModels: vi.fn(async () => [
        { id: 'legacy-model', provider: 'custom' },
        { id: 'first-model', provider: 'custom', credentialId: 'custom-one' },
        { id: 'second-model', provider: 'custom', credentialId: 'custom-two' },
      ]),
    })
    const controller = {
      client: current,
      selectedProvider: 'custom',
      selectedCredentialId: 'custom-two',
      sessionStatus: 'authenticated',
      podStatus: 'ready',
      searchQuery: '',
      providerStates: { custom: 'configured' },
      providerSummaries: {
        custom: {
          id: 'custom', name: 'Custom', status: 'available',
          offerings: [{ id: 'openai-compatible', label: 'OpenAI compatible', authModes: ['apiKey'] }],
          credentials: [
            { id: 'custom-one', offeringId: 'openai-compatible', authMode: 'apiKey', label: 'timicc', enabled: true, priority: 10, health: 'healthy', version: 1 },
            { id: 'custom-two', offeringId: 'openai-compatible', authMode: 'apiKey', label: '备用接口', enabled: true, priority: 20, health: 'healthy', version: 1 },
          ],
          selectedModels: [],
        },
      },
      loadProviders: vi.fn(async () => undefined),
      subscribe: vi.fn(() => () => undefined),
      watchPageTables: vi.fn(() => () => undefined),
      setProviderState: vi.fn(),
      loginRoutes: [],
      login: vi.fn(),
      cancelProviderLoads: () => undefined,
    } as unknown as AiConnectionsController

    render(<AiConnectionsMain controller={controller} />)

    expect(await screen.findByText('second-model')).toBeTruthy()
    expect(screen.queryByText('first-model')).toBeNull()
    expect(screen.queryByText('legacy-model')).toBeNull()
    const selectModel = screen.getByRole('button', { name: '启用 second-model' })
    await waitFor(() => expect(selectModel).toHaveProperty('disabled', false))
    fireEvent.click(selectModel)
    await waitFor(() => expect(current.saveModelSelection).toHaveBeenCalledWith(
      'custom',
      [{ id: 'second-model' }],
      'custom-two',
    ))
  })

  it.each(['replace', 'metadata', 'retry'] as const)('recovers the same failed API Key row through %s edit', async mode => {
    const saved = { id: 'failed-key', provider: 'openai' as const, offeringId: 'api-platform', authMode: 'apiKey' as const,
      label: 'Failed key', enabled: true, priority: 20, health: 'invalid' as const,
      lastFailureCode: 'authentication', maskedHint: 'sk-...old', baseUrl: 'https://api.openai.com/v1', version: 7 };
    let persist: (() => void) | undefined;
    const update = vi.fn<AiConnectionsClient['updateProviderCredential']>(async (_provider, _id, input) => {
      await new Promise<void>(resolve => { persist = resolve });
      return { ...saved, label: input.label ?? saved.label, health: 'healthy', version: 8 };
    });
    if (mode === 'retry') update.mockRejectedValueOnce(new Error('持久化失败，请重试'));
    const current = client({ updateProviderCredential: update });
    render(<AiConnectionsPanel client={current} selectedProvider="openai" providerProducts={{ openai: {
      id: 'openai', name: 'OpenAI', status: 'attention',
      offerings: [{ id: 'api-platform', label: 'API Platform', authModes: ['apiKey'] }], credentials: [saved], selectedModels: [],
    } }} />);
    fireEvent.click(await screen.findByRole('button', { name: '换一把 Key' }));
    const key = screen.getByLabelText('OpenAI API Key 输入') as HTMLInputElement;
    expect(key.value).toBe('');
    expect(key.type).toBe('password');
    fireEvent.change(key, { target: { value: mode === 'metadata' ? '   ' : '  sk-replacement  ' } });
    fireEvent.click(screen.getByRole('button', { name: '保存凭证' }));
    if (mode === 'retry') {
      expect(await screen.findAllByText('请求未完成。请确认 Xpod 正在运行且登录仍有效，然后重试。')).not.toHaveLength(0);
      expect(key.value).toBe('  sk-replacement  ');
      fireEvent.click(screen.getByRole('button', { name: '保存凭证' }));
    }
    await waitFor(() => expect(persist).toBeTypeOf('function'));
    expect(current.discoverModels).not.toHaveBeenCalled();
    expect(update).toHaveBeenLastCalledWith('openai', 'failed-key', {
      expectedVersion: 7, label: 'Failed key', baseUrl: 'https://api.openai.com/v1',
      ...(mode === 'metadata' ? {} : { apiKey: 'sk-replacement' }),
    });
    expect(current.createApiKeyCredential).not.toHaveBeenCalled();
    persist!();
    await waitFor(() => expect(current.discoverModels).toHaveBeenCalledWith('openai', { offeringId: 'api-platform', credentialId: 'failed-key' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(await screen.findByRole('button', { name: '编辑 Failed key' }));
    expect(screen.getByLabelText('OpenAI API Key 输入')).toHaveProperty('value', '');
  });

  it('retains a redacted proxy display when editing a saved credential', async () => {
    const current = client({
      updateProviderCredential: vi.fn(async (provider, credentialId, input) => ({
        id: credentialId, provider, offeringId: 'api-platform', authMode: 'apiKey' as const,
        label: input.label ?? 'Proxy key', enabled: true, priority: 10, health: 'healthy' as const,
        maskedHint: 'sk-...prod', baseUrl: input.baseUrl, proxyUrl: input.proxyUrl, version: input.expectedVersion + 1,
      })),
    })
    render(
      <AiConnectionsPanel
        client={current}
        selectedProvider="openai"
        providerProducts={{
          openai: {
            id: 'openai', name: 'OpenAI', status: 'available',
            offerings: [{ id: 'api-platform', label: 'API Platform', authModes: ['apiKey'] }],
            credentials: [{ id: 'openai-proxy-key', offeringId: 'api-platform', authMode: 'apiKey', label: 'Proxy key',
              enabled: true, priority: 10, health: 'healthy', maskedHint: 'sk-...prod',
              baseUrl: 'https://api.openai.com/v1', proxyUrl: 'https://proxy.example:8443', version: 3 }],
            selectedModels: [],
          },
        }}
      />,
    )

    fireEvent.click(await screen.findByRole('button', { name: '编辑 Proxy key' }))
    expect(screen.getByLabelText('OpenAI Proxy URL 输入')).toHaveProperty('value', 'https://proxy.example:8443')
    fireEvent.change(screen.getByLabelText('OpenAI Proxy URL 输入'), { target: { value: 'http://proxy.example:8080' } })
    fireEvent.click(screen.getByRole('button', { name: '保存凭证' }))
    await waitFor(() => expect(current.updateProviderCredential).toHaveBeenCalledWith('openai', 'openai-proxy-key', {
      expectedVersion: 3,
      label: 'Proxy key',
      baseUrl: 'https://api.openai.com/v1',
      proxyUrl: 'http://proxy.example:8080',
    }))
  })

  it('keeps a saved credential and exposes retry when automatic model sync fails', async () => {
    const current = client({
      discoverModels: vi.fn(async () => {
        throw new Error('模型目录暂时不可用')
      }),
    })
    render(
      <AiConnectionsPanel
        client={current}
        selectedProvider="openai"
        providerProducts={{
          openai: {
            id: 'openai',
            name: 'OpenAI',
            status: 'unconfigured',
            offerings: [{ id: 'api-platform', label: 'API Platform', authModes: ['apiKey'] }],
            credentials: [],
            selectedModels: [],
          },
        }}
      />,
    )

    openCreateConnection()
    fireEvent.change(screen.getByLabelText('OpenAI API Key 输入'), { target: { value: 'sk-work-secret' } })
    fireEvent.click(screen.getByRole('button', { name: '保存 OpenAI API Key' }))

    expect(await screen.findByText('API Key · sk-...new')).toBeTruthy()
    expect(await screen.findByText('请求未完成。请确认 Xpod 正在运行且登录仍有效，然后重试。')).toBeTruthy()
    expect(screen.getByRole('button', { name: '同步模型' })).toBeTruthy()
  })

  it('manages a host connection in the same pool and preserves its selected id on a login retry', async () => {
    const hosted = makeCredential({
      id: 'host-plan-connection', offeringId: 'official-subscription', authMode: 'oauth',
      label: 'Plan account', health: 'expired', priority: 15,
      custody: 'execution-host', actions: ['test', 'revoke', 'reauthorize'],
    })
    const primary = makeCredential({ id: 'primary-api-key', offeringId: 'api-platform', label: 'Primary key', priority: 10 })
    const backup = makeCredential({ id: 'backup-api-key', offeringId: 'api-platform', label: 'Backup key', priority: 20 })
    const current = client({
      beginConnect: vi.fn(async (provider, mode) => ({ provider, mode, status: 'denied' })),
    })
    const hostedOffering = catalogOffering('openai', 'official-subscription', {
      patch: { authorizationMethods: [{
        id: 'browser-oauth', authMode: 'oauth', connectMode: 'authorizationCodeOAuth',
        lifecycle: 'active', custody: 'execution-host',
      }] },
    })
    render(<AiConnectionsPanel client={current} selectedProvider="openai" providerProducts={{
      openai: catalogProvider('openai', {
        offerings: [catalogOffering('openai', 'api-platform'), hostedOffering],
        credentials: [primary, hosted, backup],
        status: 'attention',
      }),
    }} />)

    expect(await screen.findByText('Plan account')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '停用 Plan account' })).toBeNull()
    expect(screen.queryByRole('button', { name: '拖动排序 Plan account' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '重新登录' }))
    await waitFor(() => expect(current.beginConnect).toHaveBeenCalledWith('openai', 'authorizationCodeOAuth', {
      offeringId: hosted.offeringId, authorizationMethodId: 'browser-oauth', credentialId: hosted.id,
    }))
    fireEvent.click(await screen.findByRole('button', { name: '重试登录' }))
    await waitFor(() => expect(current.beginConnect).toHaveBeenCalledTimes(2))
    expect(current.beginConnect).toHaveBeenLastCalledWith('openai', 'authorizationCodeOAuth', {
      offeringId: hosted.offeringId, authorizationMethodId: 'browser-oauth', credentialId: hosted.id,
    })
    fireEvent.click(within(screen.getByRole('dialog')).getAllByRole('button', { name: '关闭' })[0]!)
    fireEvent.click(await screen.findByRole('button', { name: '测试连接 Plan account' }))
    await waitFor(() => expect(current.testProviderCredential).toHaveBeenCalledWith('openai', { credentialId: hosted.id }))
    await waitFor(() => expect(screen.getByText('测试通过')).toBeTruthy())

    fireEvent.keyDown(screen.getByRole('button', { name: '拖动排序 Backup key' }), { key: 'ArrowUp' })
    await waitFor(() => expect(current.updateProviderCredential).toHaveBeenCalledWith('openai', backup.id, {
      expectedVersion: backup.version, priority: 10,
    }))
    expect(vi.mocked(current.updateProviderCredential).mock.calls.every(([, id]) => id !== hosted.id)).toBe(true)
    fireEvent.click(await screen.findByRole('button', { name: 'Plan account 移除' }))
    fireEvent.click(screen.getByRole('button', { name: '确认删除 Plan account' }))
    await waitFor(() => expect(current.deleteProviderCredential).toHaveBeenCalledWith('openai', hosted.id))
    expect(current.disconnect).not.toHaveBeenCalled()
  })

  it('edits, toggles, deletes, tests, and reorders individual API key credentials', async () => {
    const current = client()
    render(
      <AiConnectionsPanel
        client={current}
        selectedProvider="openai"
        providerProducts={{
          openai: {
            id: 'openai',
            name: 'OpenAI',
            status: 'available',
            offerings: [{ id: 'api-platform', label: 'API Platform', authModes: ['apiKey'] }],
            credentials: [
              {
                id: 'openai-key-primary',
                offeringId: 'api-platform',
                authMode: 'apiKey',
                label: 'Primary key',
                enabled: true,
                priority: 10,
                health: 'healthy',
                maskedHint: 'sk-...prod',
                baseUrl: 'https://api.openai.com/v1',
                version: 1,
              },
              {
                id: 'openai-key-backup',
                offeringId: 'api-platform',
                authMode: 'apiKey',
                label: 'Backup key',
                enabled: false,
                priority: 20,
                health: 'unknown',
                maskedHint: 'sk-...back',
                version: 2,
              },
            ],
            selectedModels: [],
          },
        }}
      />,
    )

    fireEvent.click(await screen.findByRole('button', { name: '编辑 Primary key' }))
    fireEvent.change(screen.getByLabelText('OpenAI API Key 标签'), { target: { value: 'Primary renamed' } })
    fireEvent.change(screen.getByLabelText('OpenAI Base URL 输入'), { target: { value: 'https://proxy.example/v1' } })
    fireEvent.click(screen.getByRole('button', { name: '保存凭证' }))
    await waitFor(() => expect(current.updateProviderCredential).toHaveBeenCalledWith('openai', 'openai-key-primary', {
      expectedVersion: 1,
      label: 'Primary renamed',
      baseUrl: 'https://proxy.example/v1',
    }))
    await waitFor(() => expect(current.discoverModels).toHaveBeenCalledWith('openai', {
      offeringId: 'api-platform',
      credentialId: 'openai-key-primary',
    }))

    fireEvent.click(screen.getByRole('button', { name: '停用 Primary renamed' }))
    await waitFor(() => expect(current.updateProviderCredential).toHaveBeenCalledWith('openai', 'openai-key-primary', {
      expectedVersion: 2,
      enabled: false,
    }))

    fireEvent.click(screen.getByRole('button', { name: '测试连接 Primary renamed' }))
    await waitFor(() => expect(current.testProviderCredential).toHaveBeenCalledWith('openai', {
      credentialId: 'openai-key-primary',
    }))
    expect(await screen.findByText('测试通过')).toBeTruthy()

    expect(screen.queryByRole('button', { name: '上移 Backup key' })).toBeNull()
    fireEvent.keyDown(screen.getByRole('button', { name: '拖动排序 Backup key' }), { key: 'ArrowUp' })
    await waitFor(() => expect(current.updateProviderCredential).toHaveBeenCalledWith('openai', 'openai-key-backup', {
      expectedVersion: 2,
      priority: 10,
    }))
    expect(current.updateProviderCredential).toHaveBeenCalledWith('openai', 'openai-key-primary', {
      expectedVersion: 3,
      priority: 20,
    })

    fireEvent.click(screen.getByRole('button', { name: '删除 Backup key' }))
    fireEvent.click(screen.getByRole('button', { name: '确认删除 Backup key' }))
    await waitFor(() => expect(current.deleteProviderCredential).toHaveBeenCalledWith('openai', 'openai-key-backup'))
    expect(screen.queryByText('Backup key')).toBeNull()
  })

  it('updates the credential health badge after a connection test', async () => {
    const current = client()
    render(
      <AiConnectionsPanel
        client={current}
        selectedProvider="openai"
        providerProducts={{
          openai: {
            id: 'openai', name: 'OpenAI', status: 'configured',
            offerings: [{ id: 'api-platform', label: 'API Platform', authModes: ['apiKey'] }],
            credentials: [{
              id: 'openai-unverified', offeringId: 'api-platform', authMode: 'apiKey', label: '待验证',
              enabled: true, priority: 10, health: 'unknown', version: 1,
            }],
            selectedModels: [],
          },
        }}
      />,
    )

    expect(screen.getByLabelText('已启用 · 未验证')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '测试连接 待验证' }))
    await waitFor(() => expect(current.testProviderCredential).toHaveBeenCalled())
    expect(await screen.findByLabelText('已启用 · 有效')).toBeTruthy()
  })

  it('verifies a configured provider and merges discovered models into the catalog', async () => {
    const current = client({
      listModels: vi.fn(async () => [
        { id: 'deepseek-chat', provider: 'deepseek' as const, displayName: 'DeepSeek Chat' },
      ]),
      discoverModels: vi.fn(async (provider) => ({
        provider,
        credential: 'deepseek-credential',
        models: [
          { id: 'deepseek-chat', displayName: 'DeepSeek Chat' },
          { id: 'deepseek-reasoner', displayName: 'DeepSeek Reasoner' },
        ],
        observedAt: '2026-08-06T00:00:00.000Z',
        source: 'deepseek:/models',
      })),
    })

    render(
      <AiConnectionsPanel
        client={current}
        selectedProvider="deepseek"
        providerSummaries={{
          deepseek: {
            provider: 'deepseek',
            status: 'connected',
            authMode: 'browserAssistedApiKey',
            connect: {
              modes: ['browserAssistedApiKey'],
              configured: true,
            },
          },
        }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '同步模型' }))

    await waitFor(() => expect(current.discoverModels).toHaveBeenCalledWith('deepseek'))
    expect(await screen.findByText('连接成功，已同步 2 个模型')).toBeTruthy()
    expect(screen.getByText('DeepSeek Reasoner')).toBeTruthy()
    expect(screen.getAllByText('DeepSeek Chat')).toHaveLength(1)
  })

  it('announces an empty discovery instead of a silent success', async () => {
    const current = client({
      discoverModels: vi.fn(async (provider) => ({
        provider,
        credential: 'deepseek-credential',
        models: [],
        observedAt: '2026-08-06T00:00:00.000Z',
        source: 'deepseek:/models',
      })),
    })

    render(
      <AiConnectionsPanel
        client={current}
        selectedProvider="deepseek"
        providerSummaries={{
          deepseek: {
            provider: 'deepseek',
            status: 'connected',
            authMode: 'browserAssistedApiKey',
            connect: {
              modes: ['browserAssistedApiKey'],
              configured: true,
            },
          },
        }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '同步模型' }))

    await waitFor(() => expect(current.discoverModels).toHaveBeenCalledWith('deepseek'))
    expect(await screen.findByText(/服务商未返回任何模型/u)).toBeTruthy()
    expect(screen.getByText('暂无可用模型')).toBeTruthy()
  })

  it('surfaces a failed verification through the provider error slot', async () => {
    const current = client({
      discoverModels: vi.fn(async () => {
        throw new Error('密钥不可用。请检查密钥是否填写正确，或换一个密钥后重试。')
      }),
    })

    render(
      <AiConnectionsPanel
        client={current}
        selectedProvider="deepseek"
        providerSummaries={{
          deepseek: {
            provider: 'deepseek',
            status: 'connected',
            authMode: 'browserAssistedApiKey',
            connect: {
              modes: ['browserAssistedApiKey'],
              configured: true,
            },
          },
        }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '同步模型' }))

    expect(await screen.findByText('密钥不可用。请检查密钥是否填写正确，或换一个密钥后重试。')).toBeTruthy()
  })

  it('hides verification for providers without a credential', async () => {
    const current = client()
    render(<AiConnectionsPanel client={current} selectedProvider="openai"  />)

    await waitFor(() => expect(current.listModels).toHaveBeenCalled())

    expect(screen.queryByRole('button', { name: '同步模型' })).toBeNull()
  })

  it('adds a custom model through the editor dialog and refreshes the catalog', async () => {
    const current = client({
      listModels: vi.fn(async () => [
        { id: 'ft-assistant', provider: 'openai' as const, displayName: 'Assistant', custom: true, inputModalities: ['image'], capabilities: ['tool_call'] },
      ]),
    })

    render(
      <AiConnectionsPanel
        client={current}
        selectedProvider="openai"
        providerSummaries={{
          openai: {
            provider: 'openai',
            status: 'connected',
            authMode: 'browserAssistedApiKey',
            connect: { modes: ['browserAssistedApiKey'], configured: true },
          },
        }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '添加模型' }))
    fireEvent.change(screen.getByLabelText('模型 ID'), { target: { value: 'ft-assistant' } })
    fireEvent.change(screen.getByLabelText('显示名称'), { target: { value: 'Assistant' } })
    fireEvent.click(screen.getByRole('button', { name: '视觉识别' }))
    fireEvent.click(screen.getByRole('button', { name: '函数调用' }))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(current.saveProviderModel).toHaveBeenCalledWith('openai', {
      id: 'ft-assistant',
      displayName: 'Assistant',
      inputModalities: ['image'],
      capabilities: ['tool_call'],
    }))
    expect(await screen.findByText('Assistant')).toBeTruthy()
  })

  it('edits and deletes custom models from the catalog rows', async () => {
    const current = client({
      listModels: vi.fn(async () => [
        { id: 'ft-assistant', provider: 'openai' as const, displayName: 'Assistant', custom: true, inputModalities: ['image'] },
        { id: 'gpt-5', provider: 'openai' as const },
      ]),
    })

    render(
      <AiConnectionsPanel
        client={current}
        selectedProvider="openai"
        providerSummaries={{
          openai: {
            provider: 'openai',
            status: 'connected',
            authMode: 'browserAssistedApiKey',
            connect: { modes: ['browserAssistedApiKey'], configured: true },
          },
        }}
      />,
    )

    expect(await screen.findByText('Assistant')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '删除 gpt-5' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '编辑 Assistant' }))
    expect(screen.getByLabelText('模型 ID')).toHaveProperty('disabled', true)
    fireEvent.change(screen.getByLabelText('显示名称'), { target: { value: 'Assistant v2' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(current.saveProviderModel).toHaveBeenCalledWith('openai', {
      id: 'ft-assistant',
      displayName: 'Assistant v2',
      inputModalities: ['image'],
      capabilities: undefined,
    }))

    fireEvent.click(screen.getByRole('button', { name: '删除 Assistant' }))
    await waitFor(() => expect(current.deleteProviderModel).toHaveBeenCalledWith('openai', 'ft-assistant'))
  })

  it('opens browser-assisted key setup and submits the key without rendering it afterwards', async () => {
    const current = client()
    const openExternal = vi.fn()
    render(<AiConnectionsPanel client={current} openExternal={openExternal}  />)

    openCreateConnection()
    await waitFor(() => expect(current.beginConnect).toHaveBeenCalledWith('openai', 'browserAssistedApiKey'))
    expect(openExternal).toHaveBeenCalledWith('https://provider.example/keys')

    fireEvent.change(screen.getByLabelText('OpenAI API Key 输入'), {
      target: { value: 'sk-provider-secret' },
    })
    fireEvent.change(screen.getByLabelText('OpenAI Base URL 输入'), {
      target: { value: 'https://proxy.example/v1' },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存 OpenAI API Key' }))

    await waitFor(() => expect(current.completeApiKey).toHaveBeenCalledWith(
      'openai',
      expect.anything(),
      'sk-provider-secret',
      undefined,
      'https://proxy.example/v1',
    ))
    expect(screen.queryByDisplayValue('sk-provider-secret')).toBeNull()
    expect(screen.queryByText('sk-provider-secret')).toBeNull()
    expect(screen.getByText('已配置')).toBeTruthy()
  })

  it('yields a local Base URL draft to a fresh provider summary and submits the refreshed endpoint', async () => {
    const current = client()
    const summary = {
      provider: 'openai' as const,
      status: 'disconnected' as const,
      authMode: 'browserAssistedApiKey',
      baseUrl: 'https://old.example/v1',
      connect: { modes: ['browserAssistedApiKey' as const], configured: false },
    }
    const view = render(<AiConnectionsPanel client={current} selectedProvider="openai"
      providerSummaries={{ openai: summary }} />)

    openCreateConnection()
    await waitFor(() => expect(current.beginConnect).toHaveBeenCalledWith('openai', 'browserAssistedApiKey'))
    expect(screen.getByLabelText('OpenAI Base URL 输入')).toHaveProperty('value', 'https://old.example/v1')

    // The user types a draft endpoint.
    fireEvent.change(screen.getByLabelText('OpenAI Base URL 输入'), { target: { value: 'https://draft.example/v1' } })
    expect(screen.getByLabelText('OpenAI Base URL 输入')).toHaveProperty('value', 'https://draft.example/v1')

    // The host then reports an authoritative endpoint for this provider.
    view.rerender(<AiConnectionsPanel client={current} selectedProvider="openai"
      providerSummaries={{ openai: { ...summary, baseUrl: 'https://new.example/v1' } }} />)

    // The draft yields to the fresh summary, and the submit reads the same projection.
    await waitFor(() => expect(screen.getByLabelText('OpenAI Base URL 输入')).toHaveProperty('value', 'https://new.example/v1'))
    fireEvent.change(screen.getByLabelText('OpenAI API Key 输入'), { target: { value: 'sk-refreshed' } })
    fireEvent.click(screen.getByRole('button', { name: '保存 OpenAI API Key' }))
    await waitFor(() => expect(current.completeApiKey).toHaveBeenCalledWith(
      'openai',
      expect.anything(),
      'sk-refreshed',
      undefined,
      'https://new.example/v1',
    ))
  })

  it('recovers visibly when a browser-assisted connection expires before API Key entry', async () => {
    const current = client({
      beginConnect: vi.fn(async (provider, mode) => ({
        provider,
        mode,
        status: 'expired' as const,
        message: '连接已过期，请重新开始',
      })),
    })
    render(<AiConnectionsPanel client={current} selectedProvider="openai"  />)

    openCreateConnection()

    expect(await screen.findByText('连接已过期，请重新开始')).toBeTruthy()
    expect(screen.queryByLabelText('OpenAI API Key 输入')).toBeNull()
  })

  it('does not render raw secret material from provider errors', async () => {
    const current = client({
      beginConnect: vi.fn(async () => {
        throw new Error('upstream failed sk-live-secret xpod_once_secret apiKey=secret token=secret Authorization: Bearer secret {"secret":"json-secret"}')
      }),
    })
    render(<AiConnectionsPanel client={current} selectedProvider="openai"  />)

    openCreateConnection()

    expect(await screen.findByText('请求未完成。请确认 Xpod 正在运行且登录仍有效，然后重试。')).toBeTruthy()
    expect(document.body.textContent).not.toMatch(/sk-|xpod_|apiKey|token|Bearer|json-secret/)
  })

  it('does not offer a silent quota refresh before provider credentials are available', async () => {
    const current = client()
    render(<AiConnectionsPanel client={current} selectedProvider="openai" />)

    expect(screen.queryByRole('button', { name: /^刷新 .*额度$/ })).toBeNull()
    expect(current.quota).not.toHaveBeenCalled()
    expect(await screen.findByText('尚未添加连接')).toBeTruthy()
  })

  it('shows a visible pending state while the offering quota request is unresolved', async () => {
    const current = client({ quota: vi.fn(() => new Promise(() => {})) })
    render(<AiConnectionsPanel client={current} selectedProvider="openai" providerProducts={{
      openai: openAiApiPlatformProduct(),
    }} />)

    fireEvent.click(screen.getByRole('button', { name: '刷新 OpenAI API Platform API Key额度' }))

    expect(await screen.findByText('正在查询额度…')).toBeTruthy()
    expect((screen.getByRole('button', { name: '刷新 OpenAI API Platform API Key额度' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('queries quota for an account subscription imported from a local client', async () => {
    const current = client()
    render(<AiConnectionsPanel client={current} selectedProvider="openai" providerProducts={{
      openai: {
        id: 'openai', name: 'OpenAI', status: 'available', selectedModels: [],
        offerings: [{ id: 'official-subscription', kind: 'oauth-subscription', authModes: ['local'] }],
        credentials: [{
          id: 'imported-account', offeringId: 'official-subscription', authMode: 'oauth',
          enabled: true, priority: 10, health: 'healthy', version: 1,
        }],
      },
    }} />)

    fireEvent.click(screen.getByRole('button', { name: '刷新 OpenAI Subscription 已授权账号额度' }))

    await waitFor(() => expect(current.quota).toHaveBeenCalledWith('openai', true, {
      offeringId: 'official-subscription', credentialId: 'imported-account', credentialIri: 'imported-account',
    }))
    expect(screen.getByText('当前连接尚未接入额度查询')).toBeTruthy()
  })

  it('states unsupported quota honestly', async () => {
    const current = client()
    render(<AiConnectionsPanel client={current}  providerProducts={{
      openai: openAiApiPlatformProduct(),
    }} />)

    fireEvent.click(screen.getByRole('button', { name: '刷新 OpenAI API Platform API Key额度' }))

    await waitFor(() => expect(current.quota).toHaveBeenCalledWith('openai', true, {
      offeringId: 'api-platform',
      credentialId: 'openai-api-key',
      credentialIri: 'openai-api-key',
    }))
    expect(screen.getByText('当前连接尚未接入额度查询')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /额度详情$/ }))
    expect(screen.getByText('来源：openai:console-only')).toBeTruthy()
  })

  it('renders subscription remaining percentages and reset times for every quota window', async () => {
    const observedAt = '2026-08-09T00:00:00.000Z'
    const fiveHourReset = '2026-08-09T05:00:00.000Z'
    const weeklyReset = '2026-08-16T00:00:00.000Z'
    const current = client({
      quota: vi.fn(async () => ({
        credential: 'openai-subscription',
        status: 'available' as const,
        windows: [
          { name: 'five-hour', used: 25, limit: 100, remaining: 75, resetsAt: fiveHourReset },
          { name: 'weekly', used: 60, limit: 100, remaining: 40, resetsAt: weeklyReset },
        ],
        observedAt,
        expiresAt: '2026-08-09T00:05:00.000Z',
        source: 'openai:chatgpt-wham',
        stale: true,
      })),
    })
    render(<AiConnectionsPanel client={current} selectedProvider="openai"  providerProducts={{
      openai: {
        id: 'openai', name: 'OpenAI', status: 'available', selectedModels: [],
        offerings: [{ id: 'official-subscription', kind: 'oauth-subscription', authModes: ['oauth'] }],
        credentials: [{
          id: 'openai-subscription', offeringId: 'official-subscription', authMode: 'oauth',
          enabled: true, priority: 10, health: 'healthy', version: 1,
        }],
      },
    }} />)

    fireEvent.click(screen.getByRole('button', { name: '刷新 OpenAI Subscription 已授权账号额度' }))

    fireEvent.click(await screen.findByLabelText('已授权账号额度详情'))
    expect(screen.getByText('5 小时限制')).toBeTruthy()
    expect(screen.getByText('剩余 75%')).toBeTruthy()
    expect(screen.getByText('周限制')).toBeTruthy()
    expect(screen.getByText('剩余 40%')).toBeTruthy()
    expect(screen.getByText(`重置：${new Date(fiveHourReset).toLocaleString()}`)).toBeTruthy()
    expect(screen.getByText(`重置：${new Date(weeklyReset).toLocaleString()}`)).toBeTruthy()
    expect(screen.getByText(`更新：${new Date(observedAt).toLocaleString()}`)).toBeTruthy()
    expect(screen.getByText('来源：openai:chatgpt-wham · 数据可能已过期')).toBeTruthy()
  })

  it('renders api-platform balance and currency breakdowns for cash, voucher, and available balances', async () => {
    const current = client({
      quota: vi.fn(async () => ({
        credential: 'openai-api-platform',
        status: 'available' as const,
        balance: 18.75,
        windows: [
          { name: 'cash_balance', remaining: 12.5, currency: 'USD' },
          { name: 'voucher_balance', remaining: 6.25, currency: 'USD' },
          { name: 'available_balance', remaining: 18.75, currency: 'USD' },
        ],
        observedAt: '2026-08-10T00:00:00.000Z',
        expiresAt: '2026-08-10T00:05:00.000Z',
        source: 'openai:api-platform',
      })),
    })
    render(<AiConnectionsPanel client={current} selectedProvider="openai"  providerProducts={{
      openai: {
        id: 'openai', name: 'OpenAI', status: 'available', selectedModels: [],
        offerings: [{ id: 'api-platform', kind: 'api-platform', authModes: ['apiKey'] }],
        credentials: [{
          id: 'openai-api-platform', offeringId: 'api-platform', authMode: 'apiKey',
          enabled: true, priority: 10, health: 'healthy', version: 1,
        }],
      },
    }} />)

    fireEvent.click(screen.getByRole('button', { name: '刷新 OpenAI API Platform API Key额度' }))

    expect(await screen.findByText('余额：18.75')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('API Key额度详情'))
    expect(screen.getByText('现金余额')).toBeTruthy()
    expect(screen.getByText('剩余 12.5 USD')).toBeTruthy()
    expect(screen.getByText('赠送余额')).toBeTruthy()
    expect(screen.getByText('剩余 6.25 USD')).toBeTruthy()
    expect(screen.getByText('可用余额')).toBeTruthy()
    expect(screen.getByText('剩余 18.75 USD')).toBeTruthy()
    expect(screen.getByText('来源：openai:api-platform')).toBeTruthy()
  })

  it('renders allowlisted unsupported errors without raw details', async () => {
    const current = client({
      quota: vi.fn(async () => {
        throw new Error('unsupported: Authorization Bearer provider-secret token=provider-secret')
      }),
    })
    render(<AiConnectionsPanel
      client={current}
      selectedProvider="openai"
      providerProducts={{ openai: openAiApiPlatformProduct() }}
    />)

    fireEvent.click(screen.getByRole('button', { name: '刷新 OpenAI API Platform API Key额度' }))

    expect(await screen.findByText('This AI Connection operation is not supported.')).toBeTruthy()
    expect(document.body.textContent).not.toMatch(/Bearer|token|provider-secret/)
  })

  it('shows only the selected Provider models from the current WebID catalog', async () => {
    const current = client({
      listModels: vi.fn(async () => [
        { id: 'gpt-5.4', provider: 'openai' as const, displayName: 'GPT-5.4' },
        { id: 'claude-sonnet-4-5', provider: 'anthropic' as const, displayName: 'Claude Sonnet 4.5' },
      ]),
    })

    render(<AiConnectionsPanel client={current} selectedProvider="openai"  />)

    expect(await screen.findByText('GPT-5.4')).toBeTruthy()
    expect(screen.queryByText('Claude Sonnet 4.5')).toBeNull()
    expect(current.listModels).toHaveBeenCalledOnce()
  })

  it('does not open or poll a terminal Kimi device-code attempt', async () => {
    const current = client({
      beginConnect: vi.fn(async (provider, mode) => ({
        provider,
        mode,
        status: 'cancelled' as const,
        authorizationUrl: 'https://provider.example/stale',
        message: '用户已取消连接',
      })),
    })
    const openExternal = vi.fn()
    render(
      <AiConnectionsPanel
        client={current}
        selectedProvider="kimi"
        openExternal={openExternal}
        providerProducts={{
          kimi: {
            id: 'kimi',
            name: 'Kimi',
            status: 'unconfigured',
            offerings: [{
              id: 'official-subscription',
              label: 'Kimi 账号',
              authModes: ['oauth'],
            }],
            credentials: [],
            selectedModels: [],
          },
        }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '设备码登录' }))

    expect(await screen.findByText('用户已取消连接')).toBeTruthy()
    expect(openExternal).not.toHaveBeenCalled()
    expect(current.pollDevice).not.toHaveBeenCalled()
  })

  it('opens Xpod 密钥 creation from the list without exposing CSS client credential fields', async () => {
    const current = client()
    render(<AiConnectionsPanel client={current} selectedSection="keys" />)

    // Same header anatomy as a provider page: name, explanation affordance, link line.
    expect(await screen.findByRole('heading', { name: 'Xpod' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Xpod 说明' })).toBeTruthy()
    expect(screen.getByRole('link', { name: /访问 Xpod/ }).getAttribute('href')).toBe(current.apiBase)
    expect(screen.queryByText(/Xpod 密钥 用于让客户端把 Xpod 当作 Provider 接入/)).toBeNull()
    expect(screen.getByRole('button', { name: '新建 Xpod 密钥' }).textContent).toBe('Xpod 密钥')
    expect(screen.queryByLabelText('Xpod 密钥 名称')).toBeNull()
    const create = screen.getByRole('button', { name: '新建 Xpod 密钥' })
    await waitFor(() => expect(create).toHaveProperty('disabled', false))
    fireEvent.click(create)
    expect(screen.getByLabelText('Xpod 密钥 名称')).toHaveProperty('value', '我的 Xpod 密钥')
    // The purpose is part of the creation flow: pick a client application, not a CSS client.
    const purpose = screen.getByLabelText('Xpod 密钥 用途') as HTMLSelectElement
    expect([...purpose.options].map((option) => option.textContent)).toEqual([
      '不写入，只复制', 'Codex · 只复制配置', 'Claude Code · 只复制配置', 'Pi · 只复制配置', 'CodeBuddy · 只复制配置',
    ])
    expect(screen.getByRole('button', { name: '创建 Xpod 密钥' })).toHaveProperty('disabled', false)
    expect(screen.queryByLabelText('应用到客户端')).toBeNull()
    expect(screen.queryByLabelText('Client ID')).toBeNull()
    expect(screen.queryByLabelText('Client Secret')).toBeNull()
  })

  it('ignores a Gateway catalog response that arrives after the client changed', async () => {
    let finishStale!: (models: AiGatewayModel[]) => void
    const stale = client({
      listGatewayModels: vi.fn(() => new Promise<AiGatewayModel[]>((resolve) => { finishStale = resolve })),
    })
    const fresh = client({
      listGatewayModels: vi.fn(async () => [{ id: 'fresh-model', provider: 'openai' as const, displayName: 'Fresh Model' }]),
    })
    const view = render(<AiConnectionsPanel client={stale} selectedSection="keys" />)
    view.rerender(<AiConnectionsPanel client={fresh} selectedSection="keys" />)

    expect(await screen.findByText('Fresh Model')).toBeTruthy()
    // The first client's catalog resolves only after it was replaced; it must
    // not overwrite the catalog the current client already published.
    await act(async () => finishStale([{ id: 'stale-model', provider: 'openai' as const, displayName: 'Stale Model' }]))
    expect(screen.queryByText('Stale Model')).toBeNull()
    expect(screen.getByText('Fresh Model')).toBeTruthy()
  })
})


describe('credential drag sorting', () => {
  function pointer(target: HTMLElement, type: string, pointerType: string, clientY: number) {
    const event = new Event(type, { bubbles: true, cancelable: true })
    Object.assign(event, { pointerId: 1, pointerType, button: 0, clientY })
    fireEvent(target, event)
  }

  function pool(authMode: 'apiKey' | 'oauth', busy = false, disabled = false) {
    const move = vi.fn()
    const offering = { id: 'pool', label: 'Pool', authModes: [authMode] }
    const credentials = ['First', 'Second', 'Third'].map((label, index) => ({
      id: label, label, offeringId: 'pool', authMode, enabled: true,
      priority: (index + 1) * 10, health: 'unknown' as const, version: 1,
    }))
    render(<AiCredentialPoolSection definition={PROVIDERS.find((p) => p.id === 'openai')!}
      product={{ id: 'openai', name: 'OpenAI', status: 'available', offerings: [offering], credentials, selectedModels: [] }}
      status="configured" apiKey="" busy={busy} disabled={disabled}
      onApiKeyChange={vi.fn()} onBeginApiKey={vi.fn()} onBeginBrowser={vi.fn()}
      onSaveApiKey={vi.fn()} onDisconnect={vi.fn()} onReorderCredentials={move} />)
    return { move, offering, credentials }
  }

  it.each(['apiKey', 'oauth'] as const)('sorts %s with keyboard, including boundaries', (mode) => {
    const { move, offering, credentials } = pool(mode)
    fireEvent.keyDown(screen.getByRole('button', { name: '拖动排序 First' }), { key: 'ArrowUp' })
    expect(move).not.toHaveBeenCalled()
    fireEvent.keyDown(screen.getByRole('button', { name: '拖动排序 Third' }), { key: 'Home' })
    expect(move).toHaveBeenCalledWith(offering, credentials, 2, 0)
  })

  it.each(['mouse', 'touch'] as const)('drags only from the handle with %s', (pointerType) => {
    const { move, offering, credentials } = pool('apiKey')
    const handle = screen.getByRole('button', { name: '拖动排序 First' })
    const rows = document.querySelectorAll('[data-sortable-credential]')
    rows.forEach((row, index) => vi.spyOn(row, 'getBoundingClientRect').mockReturnValue({
      top: index * 60, bottom: (index + 1) * 60, left: 0, right: 500, width: 500, height: 60,
      x: 0, y: index * 60, toJSON() {},
    }))
    pointer(handle, 'pointerdown', pointerType, 30)
    pointer(handle, 'pointermove', pointerType, 150)
    pointer(handle, 'pointerup', pointerType, 150)
    expect(move).toHaveBeenCalledWith(offering, credentials, 0, 2)
  })

  it('keeps mixed subscription and API credentials in one list with inline quotas after cross-type drag saving', async () => {
    const product = openAiApiPlatformProduct()
    product.offerings.push({ id: 'official-subscription', kind: 'oauth-subscription', authModes: ['oauth'] })
    product.credentials = [
      { id: 'subscription', label: 'Personal', offeringId: 'official-subscription', authMode: 'oauth', enabled: true, priority: 10, health: 'healthy', version: 1 },
      { id: 'key', label: 'Work key', offeringId: 'api-platform', authMode: 'apiKey', enabled: true, priority: 20, health: 'healthy', version: 1 },
    ]
    const updateProviderCredential = vi.fn(async (_provider, id, patch) => ({
      ...product.credentials.find((credential) => credential.id === id)!,
      priority: patch.priority,
      version: patch.expectedVersion + 1,
    }))
    const quota = vi.fn(async (_provider, _refresh, input) => ({
      credential: input.credentialId, status: 'available' as const,
      balance: input.credentialId === 'key' ? 42 : undefined,
      windows: input.credentialId === 'subscription' ? [{ name: 'weekly', limit: 100, remaining: 75 }] : [],
      observedAt: '2026-09-09T00:00:00Z', expiresAt: '2026-09-10T00:00:00Z', source: 'test',
    }))
    render(<AiConnectionsPanel client={client({ updateProviderCredential, quota })}
      selectedProvider="openai" providerProducts={{ openai: product }} />)
    expect(screen.getAllByLabelText('凭据列表')).toHaveLength(1)
    expect(screen.queryByText('剩余额度')).toBeNull()
    const list = screen.getByLabelText('凭据列表')
    const rowIds = () => Array.from(list.querySelectorAll('[data-sortable-credential]')).map((row) => row.getAttribute('data-sortable-credential'))
    expect(rowIds()).toEqual(['subscription', 'key'])
    const rows = list.querySelectorAll<HTMLElement>('[data-sortable-credential]')
    expect(within(rows[0]).getByRole('group', { name: 'Personal额度' })).toBeTruthy()
    expect(within(rows[1]).getByRole('group', { name: 'Work key额度' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '刷新全部 OpenAI额度' }))
    expect(await within(rows[0]).findByText('周限制 · 剩余 75%')).toBeTruthy()
    expect(await within(rows[1]).findByText('余额：42')).toBeTruthy()
    expect(quota.mock.calls.map((call) => call[2].credentialId).sort()).toEqual(['key', 'subscription'])
    expect(within(rows[0]).queryByText('余额：42')).toBeNull()
    rows.forEach((row, index) => vi.spyOn(row, 'getBoundingClientRect').mockReturnValue({
      top: index * 60, bottom: (index + 1) * 60, left: 0, right: 500, width: 500, height: 60,
      x: 0, y: index * 60, toJSON() {},
    }))
    const handle = screen.getByRole('button', { name: '拖动排序 Personal' })
    pointer(handle, 'pointerdown', 'mouse', 30)
    pointer(handle, 'pointermove', 'mouse', 90)
    pointer(handle, 'pointerup', 'mouse', 90)
    await waitFor(() => expect(rowIds()).toEqual(['key', 'subscription']))
    expect(updateProviderCredential.mock.calls).toEqual([
      ['openai', 'key', { expectedVersion: 1, priority: 10 }],
      ['openai', 'subscription', { expectedVersion: 1, priority: 20 }],
    ])
    expect(new Set(rowIds()).size).toBe(2)
    expect(within(list).getAllByRole('group', { name: /额度$/ })).toHaveLength(2)
    expect(within(screen.getByRole('group', { name: 'Personal额度' })).getByText('周限制 · 剩余 75%')).toBeTruthy()
    expect(within(screen.getByRole('group', { name: 'Work key额度' })).getByText('余额：42')).toBeTruthy()
  })

  it('cancels a gesture without changing priority', () => {
    const { move } = pool('apiKey')
    const handle = screen.getByRole('button', { name: '拖动排序 First' })
    pointer(handle, 'pointerdown', 'touch', 30)
    pointer(handle, 'pointercancel', 'touch', 150)
    pointer(handle, 'pointerup', 'touch', 150)
    expect(move).not.toHaveBeenCalled()
  })

  it.each([[true, false], [false, true]])('prevents sorting while busy=%s disabled=%s', (busy, disabled) => {
    const { move } = pool('oauth', busy, disabled)
    const handle = screen.getByRole('button', { name: '拖动排序 First' })
    expect(handle.hasAttribute('disabled')).toBe(true)
    fireEvent.keyDown(handle, { key: 'ArrowDown' })
    expect(move).not.toHaveBeenCalled()
  })
})


it('locks credential mutations until model sync publishes the updated credential versions', async () => {
  const product = openAiApiPlatformProduct()
  product.credentials = [
    { id: 'first', label: 'First sync key', offeringId: 'api-platform', authMode: 'apiKey', enabled: true, priority: 10, health: 'healthy', version: 1 },
    { id: 'second', label: 'Second sync key', offeringId: 'api-platform', authMode: 'apiKey', enabled: true, priority: 20, health: 'healthy', version: 1 },
  ]
  let completeDiscovery!: () => void
  const discoveryReady = new Promise<void>((resolve) => { completeDiscovery = resolve })
  const persisted = { ...product, credentials: product.credentials.map((item) => ({ ...item, version: 2 })) }
  const updateProviderCredential = vi.fn(async (_provider, id, patch) => {
    const credential = persisted.credentials.find((item) => item.id === id)!
    if (patch.expectedVersion !== credential.version) throw new Error('credential_version_conflict')
    return { ...credential, priority: patch.priority, version: credential.version + 1 }
  })
  render(<AiConnectionsPanel selectedProvider="openai" providerProducts={{ openai: product }} client={client({
    discoverModels: vi.fn(async () => {
      await discoveryReady
      return { provider: 'openai', credential: 'first', models: [], observedAt: '2026-09-10T00:00:00Z', source: 'fixture' }
    }),
    listProviders: vi.fn(async () => [persisted]),
    updateProviderCredential,
  })} />)
  fireEvent.click(screen.getByRole('button', { name: /同步模型|刷新模型/ }))
  const handle = screen.getByRole('button', { name: '拖动排序 Second sync key' })
  expect(handle.hasAttribute('disabled')).toBe(true)
  expect(screen.getByRole('button', { name: '编辑 First sync key' }).hasAttribute('disabled')).toBe(true)
  fireEvent.keyDown(handle, { key: 'ArrowUp' })
  expect(updateProviderCredential).not.toHaveBeenCalled()
  completeDiscovery()
  await waitFor(() => expect(handle.hasAttribute('disabled')).toBe(false))
  fireEvent.keyDown(handle, { key: 'ArrowUp' })
  await waitFor(() => expect(updateProviderCredential).toHaveBeenCalledTimes(2))
  expect(updateProviderCredential.mock.calls.map((call) => call[2].expectedVersion)).toEqual([2, 2])
  await waitFor(() => expect(document.querySelector('[data-sortable-credential]')?.getAttribute('data-sortable-credential')).toBe('second'))
})

it('keeps account import beside New and shows import failures without opening a dialog', async () => {
  const onCreateLocalCredential = vi.fn(async () => { throw new Error('导入失败，请重试') })
  const props = {
    definition: PROVIDERS.find((provider) => provider.id === 'openai')!,
    product: { ...openAiApiPlatformProduct(), offerings: [
      { id: 'official-subscription', label: 'OpenAI Subscription', authModes: ['local' as const] },
      { id: 'api-platform', authModes: ['apiKey' as const] },
    ] },
    status: 'configured' as const, apiKey: '', busy: false,
    onApiKeyChange: vi.fn(), onBeginApiKey: vi.fn(), onBeginBrowser: vi.fn(),
    onSaveApiKey: vi.fn(), onDisconnect: vi.fn(), onCreateLocalCredential,
  }
  const { rerender } = render(<AiCredentialPoolSection {...props} />)
  expect(screen.getByRole('heading', { name: '当前连接', level: 3 })).toBeTruthy()
  const header = screen.getByTestId('provider-connect-actions')
  expect(within(header).getByRole('button', { name: '新建 API Key 连接' })).toBeTruthy()
  const importButton = within(header).getByRole('button', { name: '已有登录态' })
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(importButton)
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', '导入失败，请重试')
  expect(screen.queryByRole('dialog')).toBeNull()
  rerender(<AiCredentialPoolSection {...props} disabled />)
  expect(importButton).toHaveProperty('disabled', true)
  fireEvent.click(importButton)
  expect(onCreateLocalCredential).toHaveBeenCalledTimes(1)
})

describe('custom service groups', () => {
  const groupCredentials = [
    { id: 'custom-a', provider: 'custom' as const, offeringId: 'openai-compatible', authMode: 'apiKey' as const,
      label: 'OpenCode Go A', enabled: true, priority: 10, health: 'healthy' as const,
      baseUrl: 'https://opencode.ai/zen/go/v1', compatibility: 'openai' as const, version: 1 },
    { id: 'custom-b', provider: 'custom' as const, offeringId: 'openai-compatible', authMode: 'apiKey' as const,
      label: 'OpenCode Go B', enabled: true, priority: 20, health: 'healthy' as const,
      baseUrl: 'https://opencode.ai/inference/go/openai/v1', compatibility: 'openai' as const, version: 1 },
  ]

  it('renders one sidebar service for connections using legacy and current endpoints and selects it from either member', () => {
    const controller = {
      selectedProvider: 'custom',
      selectedCredentialId: 'custom-b',
      searchQuery: '',
      providerStates: { custom: 'configured' },
      providerSummaries: { custom: {
        id: 'custom', name: 'Custom', status: 'available', offerings: [], selectedModels: [],
        credentials: groupCredentials,
      } },
      subscribe: vi.fn(() => () => undefined),
      selectProvider: vi.fn(),
      cancelProviderLoads: () => undefined,
    } as unknown as AiConnectionsController

    render(<AiConnectionsList controller={controller} />)

    const options = screen.getAllByRole('option').filter(option => /OpenCode/u.test(option.getAttribute('aria-label') ?? ''))
    expect(options).toHaveLength(1)
    expect(options[0].getAttribute('aria-label')).toBe('OpenCode Go')
    expect(options[0].getAttribute('aria-selected')).toBe('true')
    expect(screen.queryByRole('option', { name: /OpenCode Go A/u })).toBeNull()
    fireEvent.click(options[0])
    expect(controller.selectProvider).toHaveBeenCalledWith('custom', 'custom-a')
  })

  it('shows the group title in the header and card, and scopes the group model union', async () => {
    const current = client({
      listModels: vi.fn(async () => [
        { id: 'shared-model', provider: 'custom' as const, credentialId: 'custom-a', resourceId: 'res-a' },
        { id: 'shared-model', provider: 'custom' as const, credentialId: 'custom-b', resourceId: 'res-b' },
        { id: 'sibling-only', provider: 'custom' as const, credentialId: 'custom-c', resourceId: 'res-c' },
      ]),
    })
    const controller = {
      client: current,
      selectedProvider: 'custom',
      selectedCredentialId: 'custom-b',
      sessionStatus: 'authenticated',
      podStatus: 'ready',
      searchQuery: '',
      providerStates: { custom: 'configured' },
      providerSummaries: { custom: {
        id: 'custom', name: 'Custom', status: 'available',
        offerings: [{ id: 'openai-compatible', label: 'OpenAI compatible', authModes: ['apiKey' as const] }],
        credentials: [...groupCredentials, {
          id: 'custom-c', provider: 'custom' as const, offeringId: 'openai-compatible', authMode: 'apiKey' as const,
          label: 'Sibling', enabled: true, priority: 30, health: 'healthy' as const,
          baseUrl: 'https://sibling.example/v1', version: 1,
        }],
        selectedModels: [],
      } },
      loadProviders: vi.fn(async () => undefined),
      subscribe: vi.fn(() => () => undefined),
      watchPageTables: vi.fn(() => () => undefined),
      setProviderState: vi.fn(),
      cancelProviderLoads: () => undefined,
    } as unknown as AiConnectionsController

    render(<AiConnectionsMain controller={controller} />)

    expect(await screen.findByRole('heading', { name: 'OpenCode Go' })).toBeTruthy()
    expect(await screen.findByText('shared-model')).toBeTruthy()
    expect(screen.queryByText('sibling-only')).toBeNull()
    expect(screen.getAllByText('shared-model')).toHaveLength(1)
    const select = screen.getByRole('button', { name: '启用 shared-model' })
    await waitFor(() => expect(select).toHaveProperty('disabled', false))
    fireEvent.click(select)
    await waitFor(() => expect(current.saveModelSelection).toHaveBeenCalledWith(
      'custom', [{ id: 'shared-model', resourceId: 'res-a' }], 'custom-a',
    ))
    expect(current.saveModelSelection).toHaveBeenCalledWith(
      'custom', [{ id: 'shared-model', resourceId: 'res-b' }], 'custom-b',
    )
    expect(current.saveModelSelection).not.toHaveBeenCalledWith('custom', expect.anything(), 'custom-c')
    expect(document.body.textContent).not.toContain('res-c')
  })

  it('preserves unavailable picks and writes only the member whose exact selection changed', async () => {
    const oldAccountA = {
      id: 'older-a', provider: 'custom' as const, credentialId: 'custom-a',
      resourceId: 'older-a-ref', availability: 'unavailable' as const,
    }
    const oldAccountB = {
      id: 'older-b', provider: 'custom' as const, credentialId: 'custom-b',
      resourceId: 'older-b-ref', availability: 'unavailable' as const,
    }
    const newAccountA = {
      id: 'new-a', provider: 'custom' as const, credentialId: 'custom-a', resourceId: 'new-a-ref',
    }
    const current = client({ listModels: vi.fn(async () => [oldAccountA, oldAccountB, newAccountA]) })
    render(<AiConnectionsPanel
      client={current}
      selectedProvider="custom"
      selectedCredentialIds={['custom-a', 'custom-b']}
      selectedGroupName="OpenCode Go"
      providerProducts={{ custom: {
        id: 'custom', name: 'Custom', status: 'available', offerings: [], credentials: groupCredentials,
        selectedModels: [oldAccountA, oldAccountB],
      } }}
    />)
    fireEvent.click(await screen.findByRole('button', { name: '启用 new-a' }))
    await waitFor(() => expect(current.saveModelSelection).toHaveBeenCalledTimes(1))
    expect(current.saveModelSelection).toHaveBeenCalledWith('custom', [
      { id: 'older-a', resourceId: 'older-a-ref' }, { id: 'new-a', resourceId: 'new-a-ref' },
    ], 'custom-a')
    expect(screen.getByRole('button', { name: '停用 older-b' })).toBeTruthy()

    const remove = await screen.findByRole('button', { name: '停用 older-a' })
    await waitFor(() => expect(remove).toHaveProperty('disabled', false))
    fireEvent.click(remove)
    await waitFor(() => expect(current.saveModelSelection).toHaveBeenCalledTimes(2))
    expect(current.saveModelSelection).toHaveBeenLastCalledWith('custom', [
      { id: 'new-a', resourceId: 'new-a-ref' },
    ], 'custom-a')
  })

  it('retains successful model writes when a different member rejects its selection', async () => {
    let reject!: (cause: Error) => void
    const stalled = new Promise<void>((_resolve, rejectWrite) => { reject = rejectWrite })
    const save = vi.fn(async (_provider, _models, memberId) => {
      if (memberId === 'custom-a') await stalled
    })
    const shared = ['custom-a', 'custom-b'].map((id) => ({
      id: 'shared-model', provider: 'custom' as const, credentialId: id, resourceId: id + '-ref',
    }))
    const current = client({ listModels: vi.fn(async () => shared), saveModelSelection: save })
    const onSelection = vi.fn()
    render(<AiConnectionsPanel
      client={current}
      selectedProvider="custom"
      selectedCredentialIds={['custom-a', 'custom-b']}
      providerProducts={{ custom: {
        id: 'custom', name: 'Custom', status: 'available', offerings: [], credentials: groupCredentials, selectedModels: [],
      } }}
      onModelSelectionChange={onSelection}
    />)
    fireEvent.click(await screen.findByRole('button', { name: '启用 shared-model' }))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    const toggle = await screen.findByRole('button', { name: '停用 shared-model' })
    expect(toggle).toHaveProperty('disabled', true)
    fireEvent.click(toggle)
    expect(save).toHaveBeenCalledTimes(2)
    reject(new Error('fixture member unavailable'))
    await waitFor(() => expect(onSelection).toHaveBeenLastCalledWith('custom', ['custom-b-ref']))
    expect(await screen.findByText('部分连接的模型选择保存失败。')).toBeTruthy()
    expect(await screen.findByRole('button', { name: '停用 shared-model' })).toBeTruthy()
  })

  it('leaves ambiguous grouped selections unwritten while exact model references are missing', async () => {
    const current = client({
      listModels: vi.fn(async () => ['custom-a', 'custom-b'].map((credentialId) => ({
        id: 'shared-model', provider: 'custom' as const, credentialId,
      }))),
    })
    render(<AiConnectionsPanel
      client={current}
      selectedProvider="custom"
      selectedCredentialIds={['custom-a', 'custom-b']}
      providerProducts={{ custom: {
        id: 'custom', name: 'Custom', status: 'available', offerings: [], credentials: groupCredentials, selectedModels: [],
      } }}
    />)
    fireEvent.click(await screen.findByRole('button', { name: '启用 shared-model' }))
    expect(await screen.findByText('模型归属无法确认，请先刷新模型目录。')).toBeTruthy()
    expect(current.saveModelSelection).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '启用 shared-model' })).toBeTruthy()
  })

  it('keeps one member\'s sync failure until a complete group retry succeeds', async () => {
    let failFirstMember = true
    const discoverModels = vi.fn(async (_provider: string, input?: { credentialId?: string }) => {
      if (failFirstMember && input?.credentialId === 'custom-a') throw new Error('第一个连接同步失败')
      return {
        provider: 'custom' as const,
        credential: input?.credentialId ?? 'custom',
        models: [{ id: 'shared-model' }],
        observedAt: '2026-08-06T00:00:00.000Z',
      }
    })
    const current = client({ discoverModels } as Partial<AiConnectionsClient>)
    render(<AiConnectionsPanel
      client={current}
      selectedProvider="custom"
      selectedCredentialId="custom-a"
      selectedCredentialIds={['custom-a', 'custom-b']}
      selectedGroupName="OpenCode Go"
      providerProducts={{ custom: {
        id: 'custom', name: 'Custom', status: 'available',
        offerings: [{ id: 'openai-compatible', label: 'OpenAI compatible', authModes: ['apiKey'] }],
        credentials: groupCredentials,
        selectedModels: [],
      } }}
    />)
    // An empty catalog offers 同步模型; the same callback discovers every member.
    fireEvent.click(await screen.findByRole('button', { name: '同步模型' }))
    await waitFor(() => expect(discoverModels).toHaveBeenCalledWith('custom', { credentialId: 'custom-b' }))
    // Both members are attempted independently...
    expect(discoverModels).toHaveBeenCalledWith('custom', { credentialId: 'custom-a' })
    // ...and the later success neither clears the earlier failure nor claims a
    // full-group success (`V05`: 单源失败不覆盖其他来源).
    // The failure stays the page's error; a sanitised sentence is what the user
    // reads, and the point is that it is still there after the later success.
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(screen.queryByText('已同步所选服务的全部连接')).toBeNull()
    failFirstMember = false
    fireEvent.click(screen.getByRole('button', { name: /^(?:刷新模型|同步模型)$/u }))
    await waitFor(() => expect(discoverModels).toHaveBeenCalledTimes(4))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('syncs every group member and shows a model selected by any member once', async () => {
    const current = client()
    render(<AiConnectionsPanel
      client={current}
      selectedProvider="custom"
      selectedCredentialId="custom-b"
      selectedCredentialIds={['custom-a', 'custom-b']}
      selectedGroupName="OpenCode Go"
      providerProducts={{ custom: {
        id: 'custom', name: 'Custom', status: 'available',
        offerings: [{ id: 'openai-compatible', label: 'OpenAI compatible', authModes: ['apiKey'] }],
        credentials: groupCredentials,
        selectedModels: [{ id: 'shared-model', provider: 'custom', credentialId: 'custom-b', resourceId: 'res-b' }],
      } }}
    />)
    expect(await screen.findByRole('heading', { name: 'OpenCode Go' })).toBeTruthy()
    expect(screen.getAllByText('shared-model')).toHaveLength(1)
    const toggle = screen.getByRole('button', { name: '停用 shared-model' })
    expect(toggle).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '刷新模型' }))
    await waitFor(() => expect(current.discoverModels).toHaveBeenCalledWith('custom', { credentialId: 'custom-a' }))
    expect(current.discoverModels).toHaveBeenCalledWith('custom', { credentialId: 'custom-b' })
    expect(document.body.textContent).not.toContain('sk-')
  })
})

it('exposes the declared Go transition in the actual custom connection edit dialog', async () => {
  const credential = { id: 'custom-go-existing', offeringId: 'openai-compatible', authMode: 'apiKey' as const, label: 'Go existing', enabled: true, priority: 7, health: 'healthy' as const, version: 4, baseUrl: 'https://opencode.ai/inference/go/openai/v1' }
  const product: AiProviderSummary = { ...createDefaultProviderRegistry().requireProduct('custom'), status: 'available', credentials: [credential], selectedModels: [] }
  const current = client({ updateProviderCredential: vi.fn(async (_provider, _id, patch) => ({ ...credential, ...patch, version: 5 })) })
  render(<AiConnectionsPanel client={current} selectedProvider="custom" selectedCredentialId={credential.id} providerProducts={{ custom: product }} />)
  fireEvent.click(await screen.findByRole('button', { name: '编辑 Go existing' }))
  fireEvent.change(screen.getByRole('combobox', { name: 'Custom 套餐 / 区域' }), { target: { value: 'opencode-go' } })
  fireEvent.click(screen.getByRole('button', { name: '保存凭证' }))
  await waitFor(() => expect(current.updateProviderCredential).toHaveBeenCalledWith('custom', credential.id, { expectedVersion: 4, offeringId: 'opencode-go', label: credential.label, baseUrl: credential.baseUrl }))
  expect(current.createApiKeyCredential).not.toHaveBeenCalled()
})
