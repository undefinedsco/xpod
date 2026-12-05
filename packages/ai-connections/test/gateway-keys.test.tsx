// @vitest-environment jsdom
import './setup-jsdom'
import { act, cleanup, fireEvent, render as renderUi, screen, waitFor, within } from '@testing-library/react'
import type { ReactElement } from 'react'
import { Toaster } from '@undefineds.co/shared-ui'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AiGatewayKeysSection } from '../src/AiGatewayKeysSection'
import { AiConnectionsPanel } from '../src/AiConnectionsPanel'
import { AiConnectionsRequestError, createAiConnectionsClient } from '../src/contract/ai-connections-client'
import type { AiConnectionsClient, AiGatewayModel, GatewayKeyRecord } from '../src/contract/ai-connections-client'
import type {
  AiClientConfigurationBridge,
  AiConnectionsClientId,
} from '../src/AiClientConfigurationSection'

// Every block in this file renders a panel; a single file-level teardown is what
// keeps an accessible name from matching the previous test's tree too.
afterEach(() => {
  for (const close of screen.queryAllByRole('button', { name: '关闭通知', hidden: true })) fireEvent.click(close)
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const WEB_ID = 'https://pod.example/alice/profile/card#me'
const APPLIED: GatewayKeyRecord = {
  id: 'applied-key',
  kind: 'client-credentials',
  clientCredentialId: 'xpod-work-laptop',
  owner: WEB_ID,
  scopes: ['models:read', 'chat:write'],
  createdAt: '2026-08-25T00:00:00.000Z',
  lastUsedAt: '2026-08-26T03:04:05.000Z',
  name: 'Work laptop',
  maskedHint: '********abcd1234',
  appliedTo: 'codex',
  appliedOn: 'desktop',
}
const UNBOUND: GatewayKeyRecord = {
  ...APPLIED,
  id: 'spare-key',
  name: 'Spare',
  lastUsedAt: undefined,
  appliedTo: undefined,
  appliedOn: undefined,
}
const GATEWAY_MODELS: AiGatewayModel[] = [
  { id: 'kimi-k2.5', provider: 'kimi', displayName: 'Kimi K2.5', availability: 'available', capabilities: ['tool_call'] },
  { id: 'deepseek-v4-pro', provider: 'deepseek', availability: 'available' },
  { id: 'glm-4.6', provider: 'zhipu', displayName: 'GLM 4.6', availability: 'unavailable' },
]

describe('Xpod Xpod 密钥', () => {
  beforeEach(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(async () => undefined) },
    })
  })

  it('reports missing Pod service access next to the keys and repairs it once', async () => {
    // The keys are Account-owned, so they list without Pod permission; the
    // notice is about whether the issued key can actually reach the Pod.
    const listGatewayKeys = vi.fn(async () => [APPLIED])
    const getServiceAccess = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'service_access_missing' }))
      .mockResolvedValue({ status: 'granted' })
    const authorize = vi.fn(async () => undefined)
    render(<AiGatewayKeysSection client={client({ listGatewayKeys, getServiceAccess })} onAuthorizeService={authorize} />)
    const allow = await screen.findByRole('button', { name: '允许 Xpod 访问' })
    await screen.findByText('Work laptop', { exact: true })
    expect(getServiceAccess).toHaveBeenCalledTimes(1)
    fireEvent.click(allow)
    await waitFor(() => expect(screen.queryByRole('button', { name: '允许 Xpod 访问' })).toBeNull())
    expect(authorize).toHaveBeenCalledTimes(1)
    expect(listGatewayKeys).toHaveBeenCalledTimes(2)
  })

  it('does not claim a Pod-permission problem when service access is fine', async () => {
    render(<AiGatewayKeysSection client={client()} onAuthorizeService={async () => undefined} />)
    await screen.findByText('Work laptop', { exact: true })
    expect(screen.queryByText('Xpod 尚未获准访问这个 Pod')).toBeNull()
  })

  it('creates a copy-only key without a client and copies its endpoint', async () => {
    const current = client()
    render(<AiGatewayKeysSection client={current} />)
    await screen.findByText('Work laptop', { exact: true })
    fireEvent.click(screen.getByRole('button', { name: '新建 Xpod 密钥' }))
    expect(screen.getByLabelText('Xpod 密钥 用途')).toHaveProperty('value', '')
    fireEvent.click(screen.getByRole('button', { name: '创建 Xpod 密钥' }))
    await screen.findByRole('dialog', { name: 'Xpod 密钥 已签发' })
    expect(current.createGatewayKey).toHaveBeenCalledWith({ name: '我的 Xpod 密钥' })
    expect(screen.queryByRole('button', { name: /写入 Codex/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '复制 Xpod 密钥' }))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith('plain-key'))
    expect(screen.getAllByText('范围：整个 Pod').length).toBeGreaterThan(0)
  })

  it('honors unavailable host write capability', async () => {
    const bridge = { ...configurationBridge(), available: false }
    render(<AiGatewayKeysSection client={client()} clientConfigurationBridge={bridge} />)
    await createKey()
    expect(screen.queryByRole('button', { name: '写入 Codex' })).toBeNull()
    expect(screen.getByRole('button', { name: '复制 Codex 配置' })).toBeTruthy()
    expect(bridge.inspect).not.toHaveBeenCalled()
  })

  it('presents the Xpod 密钥 page with the provider page skeleton', async () => {
    render(<AiGatewayKeysSection client={client({ listGatewayKeys: vi.fn(async () => []) })} />)
    await screen.findByText('尚未签发 Xpod 密钥')

    // Header row: mark, name, explanation affordance, link line, status badge.
    expect(screen.getByRole('heading', { name: 'Xpod' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Xpod 说明' })).toBeTruthy()
    const link = screen.getByRole('link', { name: /访问 Xpod/ })
    expect(link.getAttribute('href')).toBe('https://pod.example')
    expect(screen.getByText('未配置')).toBeTruthy()
    // The explanation moved into the ⓘ tooltip; no loose paragraph is left behind.
    expect(screen.queryByText(/把已接入的模型提供给客户端/)).toBeNull()
    // Xpod is the product name users see; the internal "Gateway" wording is gone.
    expect(document.body.textContent).not.toContain('Gateway')

    // First section: heading with the provider-style ＋ Xpod 密钥 action, empty state, 接入信息.
    expect(screen.getByRole('heading', { name: '当前连接' })).toBeTruthy()
    const create = screen.getByRole('button', { name: '新建 Xpod 密钥' })
    expect(create.textContent).toBe('Xpod 密钥')
    expect(screen.queryByText('接入信息')).toBeNull()

    // Second section: the models the Xpod publishes, in the provider model-list anatomy.
    expect(screen.getByRole('heading', { name: '可用模型' })).toBeTruthy()
    expect(screen.getByPlaceholderText('搜索模型')).toBeTruthy()
    expect(screen.getByText('Xpod 模型目录尚未就绪')).toBeTruthy()
  })

  it('lists every protocol Xpod accepts, each copying its own address', async () => {
    render(<AiGatewayKeysSection client={client()} />)
    await screen.findByText('Work laptop', { exact: true })

    await createKey()
    const access = screen.getByRole('dialog')
    // One chip per accepted protocol, named the way the client's own docs name
    // it. The two OpenAI protocols share the /v1 base, so the address says less
    // here than the protocol does and is only carried by the copy affordance.
    expect(within(access).getByText('OpenAI Chat 兼容')).toBeTruthy()
    expect(within(access).getByText('OpenAI Responses 兼容')).toBeTruthy()
    expect(within(access).getByText('Anthropic Messages 兼容')).toBeTruthy()
    expect(within(access).queryByText('https://pod.example/v1')).toBeNull()

    fireEvent.click(within(access).getByRole('button', { name: '复制 OpenAI Chat 兼容 地址' }))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith('https://pod.example/v1'))
    expect(within(access).getByRole('button', { name: '复制 OpenAI Chat 兼容 地址' }).textContent).toContain('已复制')

    fireEvent.click(within(access).getByRole('button', { name: '复制 Anthropic Messages 兼容 地址' }))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith('https://pod.example'))
  })

  it('explains what these keys are through the header affordance', async () => {
    render(<AiGatewayKeysSection client={client({ listGatewayKeys: vi.fn(async () => []) })} />)
    const explanation = screen.getByRole('button', { name: 'Xpod 说明' })
    fireEvent.focus(explanation)
    expect(await screen.findByText(/把已接入的模型提供给客户端/)).toBeTruthy()
    expect(screen.getByText(/密钥允许客户端以你的 WebID 访问整个 Pod/)).toBeTruthy()
    // Same line shape as the Provider pages: what it is, then how it is protected.
    expect(screen.getByText('密钥允许客户端以你的 WebID 访问整个 Pod。')).toBeTruthy()
  })

  it('still opens the ⓘ on hover after a capability tooltip in the model list went in transit', async () => {
    render(<AiGatewayKeysSection client={client()} gatewayModels={GATEWAY_MODELS} />)
    await screen.findByText('Kimi K2.5')

    // Entering the model list and leaving a capability glyph sets Radix's
    // per-provider "pointer in transit" flag; it must not swallow the ⓘ hover.
    const glyph = screen.getByRole('button', { name: '函数调用' })
    fireEvent.pointerMove(glyph, { pointerType: 'mouse', clientX: 10, clientY: 10 })
    expect(await screen.findByText('函数调用')).toBeTruthy()
    fireEvent.pointerLeave(glyph, { pointerType: 'mouse', clientX: 10, clientY: 10 })

    fireEvent.pointerMove(screen.getByRole('button', { name: 'Xpod 说明' }), {
      pointerType: 'mouse', clientX: 10, clientY: 10,
    })
    expect(await screen.findByText(/把已接入的模型提供给客户端/, {}, { timeout: 2000 })).toBeTruthy()
  })

  it('lists the models the Gateway publishes to clients without offering selection', async () => {
    render(<AiGatewayKeysSection client={client()} gatewayModels={GATEWAY_MODELS} />)
    await screen.findByText('Work laptop', { exact: true })
    const models = screen.getByRole('region', { name: '可用模型' })

    expect(within(models).getByText('共 3 · 已失效 1')).toBeTruthy()
    // The provider pages' name-over-id tile, so one model reads the same on
    // both pages: the display name first, its id muted underneath.
    expect(within(models).getByText('Kimi K2.5')).toBeTruthy()
    expect(within(models).getByText('kimi-k2.5')).toBeTruthy()
    expect(within(models).getByText('GLM 4.6')).toBeTruthy()
    expect(within(models).getByText('glm-4.6')).toBeTruthy()
    expect(within(models).getByText('deepseek-v4-pro')).toBeTruthy()
    expect(within(models).getByText('已失效')).toBeTruthy()
    // A model without a display name keeps its single id line.
    expect(within(models).getAllByText('deepseek-v4-pro')).toHaveLength(1)
    // Selection belongs to the provider pages; this list is read-only.
    // Read-only list: it has no enable toggle unless the host passes a selection.
    expect(within(models).queryByRole('button', { name: /^(启用|停用) / })).toBeNull()
    expect(within(models).queryByText('全选当前结果')).toBeNull()
    // The provider badge is provider-page chrome; the tile stays identical to
    // the provider page, which lists one provider and carries no such badge.
    expect(within(models).queryByText('Kimi', { exact: true })).toBeNull()
    expect(within(models).queryByText('DeepSeek', { exact: true })).toBeNull()
  })

  it('names the owner of a colliding id and copies only a server route', async () => {
    render(
      <AiGatewayKeysSection
        client={client()}
        gatewayModels={[
          { id: 'shared-model', provider: 'openai', routeId: 'openai/shared-model', displayName: 'Shared Model' },
          { id: 'shared-model', provider: 'deepseek', displayName: 'Shared Model' },
          { id: 'unique-model', provider: 'kimi', displayName: 'Unique Model' },
        ]}
        builtinDirectory={{
          status: 'ready',
          providers: [{
            id: 'xpod-builtin',
            name: 'Xpod Deployment',
            status: 'available',
            models: [{ id: 'shared-model', provider: 'xpod-builtin', displayName: 'Shared Model' }],
          }],
        }}
      />,
    )
    await screen.findByText('Work laptop', { exact: true })
    const models = screen.getByRole('region', { name: '可用模型' })

    // Only the colliding id gets its owner named, from the provider catalog (or
    // the deployment's own declared name); the unique row stays untouched.
    expect(within(models).getAllByText('Shared Model', { selector: 'span' })).toHaveLength(3)
    expect(within(models).getByText('OpenAI', { exact: true })).toBeTruthy()
    expect(within(models).getByText('DeepSeek', { exact: true })).toBeTruthy()
    expect(within(models).getByText('Xpod Deployment', { exact: true })).toBeTruthy()
    expect(within(models).queryByText('Kimi', { exact: true })).toBeNull()

    // The route is shown verbatim. The rows without one stay listed and
    // searchable by their raw id, but offer no bare-id copy.
    expect(within(models).getByText('openai/shared-model')).toBeTruthy()
    expect(within(models).queryByText('shared-model', { exact: true })).toBeNull()
    expect(within(models).getAllByRole('button', { name: /^复制 .* ID$/ }).map((button) => button.getAttribute('aria-label')))
      .toEqual(['复制 Shared Model ID', '复制 Unique Model ID'])
    fireEvent.click(within(models).getByRole('button', { name: '复制 Shared Model ID' }))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith('openai/shared-model'))

    // Discoverability is unchanged: searching the raw id still finds every row.
    fireEvent.change(within(models).getByPlaceholderText('搜索模型'), { target: { value: 'shared-model' } })
    expect(within(models).getAllByText('Shared Model', { selector: 'span' })).toHaveLength(3)
  })

  it('filters the published models and falls back to the dashed panel', async () => {
    render(<AiGatewayKeysSection client={client()} gatewayModels={GATEWAY_MODELS} />)
    await screen.findByText('Work laptop', { exact: true })

    fireEvent.change(screen.getByPlaceholderText('搜索模型'), { target: { value: 'glm' } })
    expect(screen.getByText('GLM 4.6')).toBeTruthy()
    expect(screen.queryByText('Kimi K2.5')).toBeNull()

    fireEvent.change(screen.getByPlaceholderText('搜索模型'), { target: { value: '没有这个模型' } })
    expect(screen.getByText('未找到匹配的模型')).toBeTruthy()
  })

  it('renders the models area even when the gateway publishes nothing', async () => {
    const view = render(<AiGatewayKeysSection client={client()} gatewayModels={[]} />)
    await screen.findByText('Work laptop', { exact: true })
    expect(screen.getByRole('heading', { name: '可用模型' })).toBeTruthy()
    expect(screen.getByText('暂无可用模型')).toBeTruthy()

    view.rerender(<><AiGatewayKeysSection client={client()} /><Toaster /></>)
    expect(await screen.findByText('Xpod 模型目录尚未就绪')).toBeTruthy()
  })

  it('counts the issued keys in the header badge', async () => {
    render(<AiGatewayKeysSection client={client()} />)
    await screen.findByText('Work laptop', { exact: true })
    expect(screen.getByText('已签发 2 个')).toBeTruthy()
  })

  it('records only the purpose, the binding, the last use, and destruction', async () => {
    render(<AiGatewayKeysSection client={client()} />)
    const row = (await screen.findByText('Work laptop', { exact: true })).closest('li')!
    expect(row.getAttribute('data-key-binding')).toBe('bound')
    expect(within(row).getByText('名称')).toBeTruthy()
    expect(within(row).getByText('Codex · desktop')).toBeTruthy()
    expect(within(row).getByText(new Date(APPLIED.lastUsedAt!).toLocaleString())).toBeTruthy()
    expect(within(row).getByRole('button', { name: '销毁 Work laptop' })).toBeTruthy()
  })

  it('shows an unbound key without a call record', async () => {
    render(<AiGatewayKeysSection client={client()} />)
    const row = (await screen.findByText('Spare', { exact: true })).closest('li')!
    expect(row.getAttribute('data-key-binding')).toBe('unbound')
    expect(within(row).getByText('只复制')).toBeTruthy()
    expect(within(row).getByText('暂无调用记录')).toBeTruthy()
  })

  it('offers no enable, apply, or copy affordance on existing rows', async () => {
    render(<AiGatewayKeysSection client={client()} clientConfigurationBridge={configurationBridge()} />)
    await screen.findByText('Work laptop', { exact: true })

    expect(screen.queryByRole('button', { name: '停用 Work laptop' })).toBeNull()
    expect(screen.queryByRole('button', { name: '启用 Work laptop' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Work laptop 客户端配置' })).toBeNull()
    expect(screen.queryByRole('checkbox', { name: /Work laptop 应用到/ })).toBeNull()
    expect(screen.queryByRole('button', { name: '复制 Work laptop' })).toBeNull()
    expect(screen.queryByRole('button', { name: /刷新 Work laptop 的/ })).toBeNull()
  })

  it('explains the impact before destroying a shared key', async () => {
    const current = client()
    render(<AiGatewayKeysSection client={current} />)
    fireEvent.click(await screen.findByRole('button', { name: '销毁 Work laptop' }))

    // §7.3：第一次点击只说明影响与"未记录关联"的局限，不直接删除
    expect(current.deleteGatewayKey).not.toHaveBeenCalled()
    const notice = screen.getByTestId('gateway-key-destroy-confirm')
    expect(notice.textContent).toContain('正在使用这把密钥的客户端会立即失效')
    expect(notice.textContent).toContain('已记录的应用：')

    fireEvent.click(screen.getByRole('button', { name: '取消删除 Work laptop' }))
    expect(screen.queryByTestId('gateway-key-destroy-confirm')).toBeNull()
    expect(current.deleteGatewayKey).not.toHaveBeenCalled()
  })

  it('destroys a key from its row and drops it from the list', async () => {
    const current = client()
    render(<AiGatewayKeysSection client={current} />)
    fireEvent.click(await screen.findByRole('button', { name: '销毁 Work laptop' }))
    fireEvent.click(screen.getByRole('button', { name: '确认删除 Work laptop' }))
    await waitFor(() => expect(current.deleteGatewayKey).toHaveBeenCalledWith('applied-key'))
    await waitFor(() => expect(screen.queryByText('Work laptop', { exact: true })).toBeNull())
    expect(screen.getByText('Spare', { exact: true })).toBeTruthy()
  })

  it('keeps an unrevocable client credential visible and explains why', async () => {
    const current = client({
      listGatewayKeys: vi.fn(async () => [{ ...APPLIED, clientCredentialId: undefined }]),
    })
    render(<AiGatewayKeysSection client={current} />)
    expect(await screen.findByText('Work laptop', { exact: true })).toBeTruthy()
    expect(screen.getByText('缺少密钥标识，无法在此销毁')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '销毁 Work laptop' })).toBeNull()
  })

  it('reports a failed destruction outside the key list without dropping the row', async () => {
    const current = client()
    vi.mocked(current.deleteGatewayKey).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    render(<AiGatewayKeysSection client={current} />)
    await screen.findByText('Work laptop', { exact: true })
    const section = screen.getByRole('region', { name: '当前连接' })
    const originalChildren = Array.from(section.children)
    fireEvent.click(screen.getByRole('button', { name: '销毁 Work laptop' }))
    fireEvent.click(screen.getByRole('button', { name: '确认删除 Work laptop' }))
    const notification = await screen.findByText('无法连接配置服务，请检查连接后重试。')
    expect(notification.closest('[role="status"]')).not.toBeNull()
    expect(section.contains(notification)).toBe(false)
    expect(Array.from(section.children)).toEqual(originalChildren)
    expect(screen.getByText('Work laptop', { exact: true })).toBeTruthy()
  })

  it('asks for the purpose and sends it as appliedTo when creating', async () => {
    const current = client()
    render(<AiGatewayKeysSection client={current} />)
    await screen.findByText('Work laptop', { exact: true })

    fireEvent.click(screen.getByRole('button', { name: '新建 Xpod 密钥' }))
    expect(screen.getByRole('dialog', { name: '新建 Xpod 密钥' })).toBeTruthy()
    expect(screen.getByLabelText('Xpod 密钥 名称')).toHaveProperty('value', '我的 Xpod 密钥')
    expect(screen.queryByLabelText('Client ID')).toBeNull()
    expect(screen.queryByLabelText('Client Secret')).toBeNull()

    const create = screen.getByRole('button', { name: '创建 Xpod 密钥' })
    expect(create).toHaveProperty('disabled', false)
    fireEvent.change(screen.getByLabelText('Xpod 密钥 名称'), { target: { value: 'Laptop' } })
    fireEvent.change(screen.getByLabelText('Xpod 密钥 用途'), { target: { value: 'claude-code' } })
    expect(create).toHaveProperty('disabled', false)
    fireEvent.click(create)

    await screen.findByRole('dialog', { name: 'Xpod 密钥 已签发' })
    expect(current.createGatewayKey).toHaveBeenCalledWith({ name: 'Laptop', appliedTo: 'claude-code' })
    expect(screen.getByText('已签发「Laptop」，用途：Claude Code。')).toBeTruthy()
  })

  it('keeps copy and apply inside the creation flow and binds the new row to its purpose', async () => {
    const current = client()
    const bridge = configurationBridge()
    render(<AiGatewayKeysSection client={current} clientConfigurationBridge={bridge} />)
    await createKey()

    // No copy affordance exists on the row; the wrapper is only offered while the flow is open.
    expect(screen.queryByLabelText('Xpod 密钥 名称')).toBeNull()
    expect(screen.queryByRole('button', { name: '复制 我的 Xpod 密钥' })).toBeNull()
    const row = screen.getByText('我的 Xpod 密钥', { exact: true }).closest('li')!
    expect(within(row).getByText('Codex')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '复制 Xpod 密钥' }))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith('plain-key'))
    expect(document.body.textContent).not.toContain('plain-key')

    fireEvent.click(screen.getByRole('button', { name: '复制 Codex 配置' }))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(expect.stringContaining('model_providers.xpod')))

    fireEvent.click(screen.getByRole('button', { name: '写入 Codex' }))
    await screen.findByText(appliedMessage('Codex'))
    expect(bridge.plan).toHaveBeenCalledWith({ client: 'codex', endpoint: current.apiBase })
    expect(bridge.apply).toHaveBeenCalledWith({ client: 'codex', planId: 'plan', apiKey: 'plain-key' })
    expect(screen.getByText('已应用到 Codex')).toBeTruthy()
    // Copying and applying reuse the in-session wrapper; they never issue another key.
    expect(current.createGatewayKey).toHaveBeenCalledTimes(1)
  })

  it('tests the applied session plan once and refreshes only a matching verified key', async () => {
    const fingerprint = 'a'.repeat(64)
    const current = client()
    vi.mocked(current.createGatewayKey).mockResolvedValue({ plaintext: 'plain-key', record: { ...APPLIED, id: 'created-key', name: '我的 Xpod 密钥', fingerprint } })
    const bridge = configurationBridge()
    let finish!: (status: { status: 'configured'; appliedKeyFingerprint: string }) => void
    vi.mocked(bridge.verify).mockImplementation(() => new Promise(resolve => { finish = resolve }))
    render(<AiGatewayKeysSection client={current} clientConfigurationBridge={bridge} />)
    await createKey()
    fireEvent.click(screen.getByRole('button', { name: '写入 Codex' }))
    await screen.findByText(appliedMessage('Codex'))
    fireEvent.click(screen.getByRole('button', { name: '完成' }))
    fireEvent.click(await screen.findByRole('button', { name: '测试一次' }))
    await waitFor(() => expect(bridge.verify).toHaveBeenCalledWith({ client: 'codex', planId: 'plan' }))
    expect(screen.getByRole('button', { name: '正在测试…' })).toHaveProperty('disabled', true)
    finish({ status: 'configured', appliedKeyFingerprint: fingerprint })
    await waitFor(() => expect(screen.queryByRole('button', { name: '测试一次' })).toBeNull())
    expect(screen.queryByText('已写入，还没验证')).toBeNull()
    expect(current.createGatewayKey).toHaveBeenCalledTimes(1)
    expect(bridge.apply).toHaveBeenCalledTimes(1)
    expect(document.body.textContent).not.toContain('plain-key')
  })

  it('keeps an unverifiable test result unknown and retries failures without applying another key', async () => {
    const fingerprint = 'a'.repeat(64)
    const current = client()
    vi.mocked(current.createGatewayKey).mockResolvedValue({ plaintext: 'plain-key', record: { ...APPLIED, id: 'created-key', name: '我的 Xpod 密钥', fingerprint } })
    const bridge = configurationBridge()
    vi.mocked(bridge.verify).mockRejectedValueOnce(new Error('plain-key')).mockResolvedValueOnce({ status: 'unverifiable' })
    render(<AiGatewayKeysSection client={current} clientConfigurationBridge={bridge} />)
    await createKey()
    fireEvent.click(screen.getByRole('button', { name: '写入 Codex' }))
    await screen.findByText(appliedMessage('Codex'))
    fireEvent.click(screen.getByRole('button', { name: '完成' }))
    fireEvent.click(await screen.findByRole('button', { name: '测试一次' }))
    await screen.findByText('客户端配置测试失败，请重试。')
    expect(document.body.textContent).not.toContain('plain-key')
    fireEvent.click(screen.getByRole('button', { name: '测试一次' }))
    await waitFor(() => expect(bridge.verify).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByRole('button', { name: '测试一次' })).toHaveProperty('disabled', false))
    expect(screen.getByText('已写入，还没验证')).toBeTruthy()
    expect(bridge.inspect).toHaveBeenCalledTimes(4)
    expect(current.createGatewayKey).toHaveBeenCalledTimes(1)
    expect(bridge.apply).toHaveBeenCalledTimes(1)
  })

  it.each(['configured', 'drifted'] as const)('keeps the current %s inspection when binding a successful verify result', async (status) => {
    const fingerprint = 'a'.repeat(64)
    const current = client()
    vi.mocked(current.createGatewayKey).mockResolvedValue({ plaintext: 'plain-key', record: { ...APPLIED, id: 'created-key', name: '我的 Xpod 密钥', fingerprint } })
    const bridge = configurationBridge()
    render(<AiGatewayKeysSection client={current} clientConfigurationBridge={bridge} />)
    await createKey()
    fireEvent.click(screen.getByRole('button', { name: '写入 Codex' }))
    await screen.findByText(appliedMessage('Codex'))
    fireEvent.click(screen.getByRole('button', { name: '完成' }))
    vi.mocked(bridge.inspect).mockResolvedValue({ status, appliedKeyFingerprint: fingerprint })
    fireEvent.click(await screen.findByRole('button', { name: '测试一次' }))
    await waitFor(() => expect(screen.queryByText('已写入，还没验证')).toBeNull())
    expect(bridge.verify).toHaveBeenCalledWith({ client: 'codex', planId: 'plan' })
    expect(bridge.inspect).toHaveBeenCalledTimes(5)
    if (status === 'drifted') expect(screen.getByText('配置被改动过')).toBeTruthy()
  })

  it('ignores verification results from a session that changed while the request was pending', async () => {
    const fingerprint = 'a'.repeat(64)
    const record = { ...APPLIED, id: 'created-key', name: '我的 Xpod 密钥', fingerprint }
    const current = client()
    vi.mocked(current.createGatewayKey).mockResolvedValue({ plaintext: 'plain-key', record })
    const bridge = configurationBridge()
    let finish!: (status: { status: 'drifted'; appliedKeyFingerprint: string }) => void
    vi.mocked(bridge.verify).mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const view = render(<AiGatewayKeysSection client={current} clientConfigurationBridge={bridge} />)
    await createKey()
    fireEvent.click(screen.getByRole('button', { name: '写入 Codex' }))
    await screen.findByText(appliedMessage('Codex'))
    fireEvent.click(screen.getByRole('button', { name: '完成' }))
    fireEvent.click(await screen.findByRole('button', { name: '测试一次' }))
    await waitFor(() => expect(bridge.verify).toHaveBeenCalledTimes(1))
    const nextBridge = configurationBridge()
    vi.mocked(nextBridge.inspect).mockResolvedValue({ status: 'configured', appliedKeyFingerprint: fingerprint })
    view.rerender(<><AiGatewayKeysSection client={client({ listGatewayKeys: vi.fn(async () => [record]) })} clientConfigurationBridge={nextBridge} /><Toaster /></>)
    await waitFor(() => expect(nextBridge.inspect).toHaveBeenCalledTimes(4))
    await act(async () => { finish({ status: 'drifted', appliedKeyFingerprint: fingerprint }) })
    expect(screen.queryByText('配置被改动过')).toBeNull()
    expect(screen.queryByRole('button', { name: '测试一次' })).toBeNull()
    expect(nextBridge.verify).not.toHaveBeenCalled()
  })

  it('does not offer testing for a historical unverifiable key without a session plan', async () => {
    const fingerprint = 'a'.repeat(64)
    const bridge = configurationBridge()
    vi.mocked(bridge.inspect).mockResolvedValue({ status: 'unverifiable', appliedKeyFingerprint: fingerprint })
    render(<AiGatewayKeysSection client={client({ listGatewayKeys: vi.fn(async () => [{ ...APPLIED, fingerprint }]) })} clientConfigurationBridge={bridge} />)
    await screen.findByText('已写入，还没验证')
    expect(screen.queryByRole('button', { name: '测试一次' })).toBeNull()
    expect(bridge.verify).not.toHaveBeenCalled()
  })

  it.each(['disabled', 'different fingerprint'])('does not test a %s row after an applied key changes', async (change) => {
    const fingerprint = 'a'.repeat(64)
    const record = { ...APPLIED, id: 'created-key', name: '我的 Xpod 密钥', fingerprint }
    const current = client()
    vi.mocked(current.createGatewayKey).mockResolvedValue({ plaintext: 'plain-key', record })
    const bridge = configurationBridge()
    const view = render(<AiGatewayKeysSection client={current} clientConfigurationBridge={bridge} />)
    await createKey()
    fireEvent.click(screen.getByRole('button', { name: '写入 Codex' }))
    await screen.findByText(appliedMessage('Codex'))
    fireEvent.click(screen.getByRole('button', { name: '完成' }))
    await screen.findByRole('button', { name: '测试一次' })
    vi.mocked(current.listGatewayKeys).mockResolvedValue([{ ...record, ...(change === 'disabled' ? { disabledAt: '2026-10-04T00:00:00Z' } : { fingerprint: 'b'.repeat(64) }) }])
    view.rerender(<><AiGatewayKeysSection client={current} clientConfigurationBridge={bridge} liveRevision={1} /><Toaster /></>)
    await waitFor(() => expect(screen.queryByRole('button', { name: '测试一次' })).toBeNull())
    expect(bridge.verify).not.toHaveBeenCalled()
  })

  it('keeps a session-applied key testable after an Account refresh that carries no binding', async () => {
    const resource = 'https://id.example/.account/credentials/one/'
    let entries = [{ clientId: 'client-id-1', label: 'Work laptop', resource, webId: WEB_ID }]
    const credentials = {
      create: vi.fn(async () => ({ apiKey: 'sk-first-wrapper', clientId: 'client-id-1', resource })),
      list: vi.fn(async () => entries),
      revoke: vi.fn(async () => undefined),
    }
    const current = realClient(credentials)
    const bridge = configurationBridge()
    const view = render(<AiGatewayKeysSection client={current} clientConfigurationBridge={bridge} />)
    await createKey()
    fireEvent.click(screen.getByRole('button', { name: '写入 Codex' }))
    await screen.findByText(appliedMessage('Codex'))
    fireEvent.click(screen.getByRole('button', { name: '完成' }))

    // The Account list owns no application state, so the refreshed row comes back without
    // `appliedTo`; the session still knows the plan it wrote and must keep offering its test.
    view.rerender(<><AiGatewayKeysSection client={current} clientConfigurationBridge={bridge} liveRevision={1} /><Toaster /></>)
    await waitFor(() => expect(credentials.list).toHaveBeenCalledTimes(2))
    expect(rowByKey('client-id-1')?.getAttribute('data-key-binding')).toBe('bound')
    fireEvent.click(await screen.findByRole('button', { name: '测试一次' }))
    await waitFor(() => expect(bridge.verify).toHaveBeenCalledWith({ client: 'codex', planId: 'plan' }))

    // Once the Account stops listing the key, the observation goes with it: a row that reappears
    // later is not handed back a binding it no longer has evidence for.
    entries = []
    view.rerender(<><AiGatewayKeysSection client={current} clientConfigurationBridge={bridge} liveRevision={2} /><Toaster /></>)
    await waitFor(() => expect(rowByKey('client-id-1')).toBeNull())
    entries = [{ clientId: 'client-id-1', label: 'Work laptop', resource, webId: WEB_ID }]
    view.rerender(<><AiGatewayKeysSection client={current} clientConfigurationBridge={bridge} liveRevision={3} /><Toaster /></>)
    await waitFor(() => expect(rowByKey('client-id-1')?.getAttribute('data-key-binding')).toBe('unbound'))
    expect(screen.queryByRole('button', { name: '测试一次' })).toBeNull()
  })

  it('does not hand a refreshed row a binding when the session digest changed', async () => {
    const resource = 'https://id.example/.account/credentials/one/'
    const credentials = {
      create: vi.fn(async () => ({ apiKey: 'sk-first-wrapper', clientId: 'client-id-1', resource })),
      list: vi.fn(async () => [{ clientId: 'client-id-1', label: 'Work laptop', resource, webId: WEB_ID }]),
      revoke: vi.fn(async () => undefined),
    }
    const current = realClient(credentials)
    const bridge = configurationBridge()
    const view = render(<AiGatewayKeysSection client={current} clientConfigurationBridge={bridge} />)
    await createKey()
    fireEvent.click(screen.getByRole('button', { name: '写入 Codex' }))
    await screen.findByText(appliedMessage('Codex'))
    fireEvent.click(screen.getByRole('button', { name: '完成' }))
    expect(rowByKey('client-id-1')?.getAttribute('data-key-binding')).toBe('bound')

    // A different wrapper is issued for the same credential id, so this session's digest for the
    // key changes: the old application must not be attributed to the row that now carries it.
    credentials.create.mockResolvedValueOnce({ apiKey: 'sk-second-wrapper', clientId: 'client-id-1', resource })
    await current.createGatewayKey({ name: 'Work laptop' })

    view.rerender(<><AiGatewayKeysSection client={current} clientConfigurationBridge={bridge} liveRevision={1} /><Toaster /></>)
    await waitFor(() => expect(credentials.list).toHaveBeenCalledTimes(2))
    expect(rowByKey('client-id-1')?.getAttribute('data-key-binding')).toBe('unbound')
    expect(screen.queryByRole('button', { name: '测试一次' })).toBeNull()
  })
  it('offers the client configuration copy for the declared purpose', async () => {
    const current = client()
    render(<AiGatewayKeysSection client={current} />)
    await createKey('我的 Xpod 密钥', 'claude-code')
    fireEvent.click(screen.getByRole('button', { name: '复制 Claude Code 配置' }))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expect.stringContaining('ANTHROPIC_AUTH_TOKEN')))
  })

  it('applies immediately with the plan confirmation token', async () => {
    const bridge = configurationBridge()
    vi.mocked(bridge.plan).mockResolvedValueOnce({
      client: 'codex',
      planId: 'confirm-plan',
      changes: [{ target: '~/.codex/config.toml', action: 'update', backup: true }],
      confirmation: { required: true, token: 'CONFIRM', targetHash: 'hash', message: '覆盖现有配置' },
    })
    render(<AiGatewayKeysSection client={client()} clientConfigurationBridge={bridge} />)
    await createKey()
    fireEvent.click(screen.getByRole('button', { name: '写入 Codex' }))
    await screen.findByText(appliedMessage('Codex'))
    expect(screen.queryByLabelText('输入应用确认码')).toBeNull()
    expect(bridge.apply).toHaveBeenCalledWith({
      client: 'codex',
      planId: 'confirm-plan',
      apiKey: 'plain-key',
      confirmation: { token: 'CONFIRM', targetHash: 'hash' },
    })
  })

  it('keeps the failure inside the creation flow so it can be retried', async () => {
    const current = client()
    const bridge = configurationBridge()
    vi.mocked(bridge.apply).mockRejectedValueOnce(new Error('application failed'))
    render(<AiGatewayKeysSection client={current} clientConfigurationBridge={bridge} />)
    await createKey()

    fireEvent.click(screen.getByRole('button', { name: '写入 Codex' }))
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'application failed')
    expect(screen.queryByText('已应用到 Codex')).toBeNull()
    expect(current.createGatewayKey).toHaveBeenCalledTimes(1)
    expect(current.deleteGatewayKey).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '写入 Codex' }))
    await screen.findByText(appliedMessage('Codex'))
    expect(bridge.apply).toHaveBeenCalledTimes(2)
  })

  it('refuses to hand out the wrapper once the creating session is gone', async () => {
    const bridge = configurationBridge()
    const view = render(<AiGatewayKeysSection client={client()} clientConfigurationBridge={bridge} />)
    await screen.findByText('Work laptop', { exact: true })
    await createKey()

    // A new client object means a new session: the cached wrapper must not survive it.
    view.rerender(<><AiGatewayKeysSection client={client()} clientConfigurationBridge={bridge} /><Toaster /></>)
    fireEvent.click(screen.getByRole('button', { name: '复制 Xpod 密钥' }))
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      '这个 Xpod 密钥 只在创建时可见：请销毁它，然后重新创建并立即复制或应用。',
    )
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled()
  })

  it('resumes the issued flow after the dialog is closed without reissuing', async () => {
    const current = client()
    render(<AiGatewayKeysSection client={current} />)
    await createKey()
    fireEvent.click(screen.getByRole('button', { name: '完成' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    fireEvent.click(screen.getByRole('button', { name: '新建 Xpod 密钥' }))
    expect(screen.getByRole('dialog', { name: 'Xpod 密钥 已签发' })).toBeTruthy()
    expect(current.createGatewayKey).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '再建一个' }))
    expect(screen.getByRole('dialog', { name: '新建 Xpod 密钥' })).toBeTruthy()
    expect(screen.getByLabelText('Xpod 密钥 用途')).toHaveProperty('value', '')
  })

  it('returns focus to the create button after the dialog is cancelled or escaped', async () => {
    // Real shared-ui Dialog primitive: the invoking control must be the Radix
    // trigger so its focus is restored on close. A mock would not prove this.
    render(<AiGatewayKeysSection client={client()} />)
    await screen.findByText('Work laptop', { exact: true })
    const trigger = screen.getByRole('button', { name: '新建 Xpod 密钥' })
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog')

    fireEvent.click(trigger)
    expect(screen.getByRole('dialog', { name: '新建 Xpod 密钥' })).toBeTruthy()
    await waitFor(() => expect(trigger.getAttribute('aria-expanded')).toBe('true'))

    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(trigger))

    fireEvent.click(trigger)
    expect(screen.getByRole('dialog', { name: '新建 Xpod 密钥' })).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape', code: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })

  it('does not substitute Pod models when the Gateway catalog is unavailable', async () => {
    const current = client({
      listModels: vi.fn(async () => [{ id: 'unselected-pod-model', provider: 'kimi' as const }]),
      listGatewayModels: vi.fn(() => Promise.reject(new Error('catalog unavailable'))),
    })
    const bridge = configurationBridge()
    renderUi(<AiConnectionsPanel client={current} selectedSection="keys" clientConfigurationBridge={bridge} />)
    await waitFor(() => expect(current.listGatewayModels).toHaveBeenCalledTimes(1))
    await createKey()
    fireEvent.click(screen.getByRole('button', { name: '写入 Codex' }))
    await screen.findByText(appliedMessage('Codex'))
    expect(bridge.plan).toHaveBeenLastCalledWith({ client: 'codex', endpoint: current.apiBase })
    expect(current.listGatewayModels).toHaveBeenCalledTimes(1)
    expect(current.listModels).toHaveBeenCalledTimes(1)
  })

  it('passes only the preloaded Gateway catalog to Codex without fetching during apply', async () => {
    const gatewayModels = [
      { id: 'team/shared', routeId: 'openai/team/shared', provider: 'openai' as const, displayName: 'Team OpenAI' },
      { id: 'team/shared', routeId: 'deepseek/team/shared', provider: 'deepseek' as const, displayName: 'Team DeepSeek' },
      { id: 'blocked-alias', provider: 'openai' as const },
      { id: 'blocked-alias', provider: 'deepseek' as const },
      { id: 'kimi-k2.5', provider: 'kimi' as const },
    ]
    const current = client({
      listModels: vi.fn(async () => [{ id: 'unselected-pod-model', provider: 'kimi' as const }]),
      listGatewayModels: vi.fn(async () => gatewayModels),
    })
    const bridge = configurationBridge()
    renderUi(<AiConnectionsPanel client={current} selectedSection="keys" clientConfigurationBridge={bridge} />)
    await waitFor(() => expect(current.listGatewayModels).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('openai/team/shared')).toBeTruthy()
    expect(screen.getByText('deepseek/team/shared')).toBeTruthy()
    await createKey()
    fireEvent.click(screen.getByRole('button', { name: '写入 Codex' }))
    await screen.findByText('Codex 配置已应用。')
    expect(bridge.plan).toHaveBeenLastCalledWith({ client: 'codex', endpoint: current.apiBase, activeModels: [
      { id: 'openai/team/shared', provider: 'openai', displayName: 'Team OpenAI' },
      { id: 'deepseek/team/shared', provider: 'deepseek', displayName: 'Team DeepSeek' },
      { id: 'kimi-k2.5', provider: 'kimi' },
    ] })
    expect(current.listGatewayModels).toHaveBeenCalledTimes(1)
    expect(current.listModels).toHaveBeenCalledTimes(1)
  })
})

function appliedMessage(target: string) {
  return target === 'Codex' ? 'Codex 连接配置已应用，模型目录尚未加载，请稍后刷新配置。' : `${target} 配置已应用。`
}

function render(ui: ReactElement) {
  return renderUi(<>{ui}<Toaster /></>)
}

async function createKey(name = '我的 Xpod 密钥', purpose: AiConnectionsClientId = 'codex') {
  await screen.findByText('Work laptop', { exact: true })
  fireEvent.click(screen.getByRole('button', { name: '新建 Xpod 密钥' }))
  fireEvent.change(screen.getByLabelText('Xpod 密钥 名称'), { target: { value: name } })
  fireEvent.change(screen.getByLabelText('Xpod 密钥 用途'), { target: { value: purpose } })
  fireEvent.click(screen.getByRole('button', { name: '创建 Xpod 密钥' }))
  await screen.findByRole('dialog', { name: 'Xpod 密钥 已签发' })
}

function client(overrides: Partial<AiConnectionsClient> = {}): AiConnectionsClient {
  return {
    webId: WEB_ID,
    apiBase: 'https://pod.example',
    listGatewayKeys: vi.fn(async () => [APPLIED, UNBOUND]),
    getServiceAccess: vi.fn(async () => ({ status: 'granted' })),
    // The declared purpose stays a session-local annotation on the new row.
    createGatewayKey: vi.fn(async (input: { name: string; appliedTo?: string }) => ({
      plaintext: 'plain-key',
      record: {
        ...APPLIED,
        id: 'created-key',
        name: input.name,
        appliedTo: input.appliedTo,
        appliedOn: undefined,
        lastUsedAt: undefined,
      },
    })),
    deleteGatewayKey: vi.fn(async () => undefined),
    ...overrides,
  } as unknown as AiConnectionsClient
}

function configurationBridge(): AiClientConfigurationBridge {
  return {
    inspect: vi.fn(async () => ({ status: 'notConfigured' as const })),
    plan: vi.fn(async ({ client }) => ({ client, planId: 'plan', changes: [] })),
    apply: vi.fn(async () => ({ applied: true as const })),
    verify: vi.fn(async () => ({ status: 'configured' as const })),
    restore: vi.fn(async () => ({ status: 'notConfigured' as const })),
  }
}

/**
 * The real request client over a fake Account capability. Using it (rather than a fixture that
 * already carries `appliedTo`) is what makes a refresh genuinely drop the binding, because the
 * Account list is the only key source and it owns no application state.
 */
function realClient(credentials: unknown): AiConnectionsClient {
  return createAiConnectionsClient({
    webId: WEB_ID,
    podBaseUrl: 'https://pod.example',
    authenticatedFetch: (() => {
      throw new Error('no Pod request is expected for Account credential management')
    }) as unknown as typeof fetch,
    clientCredentials: credentials as never,
  })
}

function rowByKey(id: string): HTMLElement | null {
  return document.querySelector(`li[data-key-id="${id}"]`)
}

describe('Xpod model list selection', () => {
  it('withdraws and republishes a model through the same selection the provider pages write', async () => {
    const saveModelSelection = vi.fn(async () => undefined)
    render(
      <AiConnectionsPanel
        client={client({
          saveModelSelection,
          // The projection names the model by id; the Pod stores the selection
          // as the model's resource, so both sides have to key on the same one.
          listModels: vi.fn(async () => [{ id: 'gpt-5', provider: 'openai' as const, resourceId: 'openai.ttl#gpt-5' }]),
          listGatewayModels: vi.fn(async () => [{ id: 'gpt-5', provider: 'openai' as const, displayName: 'GPT-5' }]),
        })}
        selectedSection="keys"
        providerProducts={{
          openai: {
            id: 'openai',
            name: 'OpenAI',
            status: 'available',
            offerings: [],
            credentials: [],
            selectedModels: [{ id: 'gpt-5', provider: 'openai', resourceId: 'openai.ttl#gpt-5' }],
          },
        }}
      />,
    )

    // 停用 withdraws it from the models list endpoint, which is the account's
    // selection; 启用 puts it back.
    const disable = await screen.findByRole('button', { name: '停用 GPT-5' })
    fireEvent.click(disable)
    await waitFor(() => expect(saveModelSelection).toHaveBeenLastCalledWith('openai', []))

    const enable = await screen.findByRole('button', { name: '启用 GPT-5' })
    fireEvent.click(enable)
    await waitFor(() => expect(saveModelSelection).toHaveBeenLastCalledWith(
      'openai',
      [{ id: 'gpt-5', resourceId: 'openai.ttl#gpt-5' }],
    ))
  })

  it('retains the last published directory when the post-selection refresh fails', async () => {
    const catalog = [{ id: 'projected', provider: 'openai' as const }]
    const listGatewayModels = vi.fn(async () => catalog)
      .mockResolvedValueOnce(catalog)
      .mockRejectedValueOnce(new Error('fixture routing directory offline'))
    const saveModelSelection = vi.fn(async () => undefined)
    render(<AiConnectionsPanel
      client={client({ listModels: vi.fn(async () => catalog), listGatewayModels, saveModelSelection })}
      selectedSection="keys"
    />)
    fireEvent.click(await screen.findByRole('button', { name: '启用 projected' }))
    expect(await screen.findByText(/Xpod 模型目录读取失败/)).toBeTruthy()
    expect(screen.getByText('上次读取的 Xpod 模型')).toBeTruthy()
    const retained = screen.getByRole<HTMLButtonElement>('button', { name: '停用 projected' })
    expect(retained.disabled).toBe(true)
    expect(saveModelSelection).toHaveBeenCalledTimes(1)
  })
})

/**
 * Root's 0.4.33 observation, reproduced through the real client: a deployment
 * that advertises `xpod-builtin` (read-only) plus `linx`/`linx-lite`, while the
 * personal provider read fails with the very error the production page showed.
 *
 * The personal failure must stay visible for personal operations, and the
 * declared models must still render. They render in the SAME list, search and
 * type filter as the personal models (spec §9.2), not in a second area.
 */
describe('deployment built-in models in the unified catalogue', () => {
  const PRODUCTION_PROVIDERS = {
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
  const PRODUCTION_MODELS = {
    object: 'list',
    data: [
      { id: 'linx', object: 'model', owned_by: 'xpod-builtin', display_name: 'linx', protocols: ['chatCompletions', 'responses'] },
      { id: 'linx-lite', object: 'model', owned_by: 'xpod-builtin', display_name: 'linx-lite', protocols: ['chatCompletions', 'responses'] },
    ],
  }

  function productionClient(options: {
    personalFails?: boolean
    clientCredentials?: unknown
  } = {}): { client: AiConnectionsClient; fetches: string[] } {
    const fetches: string[] = []
    const authenticatedFetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      fetches.push(new URL(url).pathname)
      if (url.endsWith('/v1/models')) {
        return new Response(JSON.stringify(PRODUCTION_MODELS), {
          status: 200, headers: { 'content-type': 'application/json' },
        })
      }
      // The deployment's own row and the personal failure are independent facts:
      // the same request carries both, exactly as the production route answers.
      return new Response(JSON.stringify(PRODUCTION_PROVIDERS), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'X-Xpod-Builtin-Providers': 'xpod-builtin',
          'Access-Control-Expose-Headers': 'X-Xpod-Builtin-Providers',
        },
      })
    }) as unknown as typeof fetch
    const real = createAiConnectionsClient({
      webId: WEB_ID,
      podBaseUrl: 'https://pod.example',
      authenticatedFetch,
      ...(options.clientCredentials ? { clientCredentials: options.clientCredentials as never } : {}),
    })
    const client = options.personalFails
      ? {
          ...real,
          // The published 0.1.0 parser's failure: a personal read rejects while
          // the declared directory is a separate read that still succeeds.
          listProviders: vi.fn(async () => {
            throw new Error('AI Connection request failed (HTTP 404)')
          }),
          listModels: vi.fn(async () => {
            throw new Error('AI Connection request failed (HTTP 404)')
          }),
        }
      : real
    return { client: client as AiConnectionsClient, fetches }
  }

  it('renders the declared models in the unified list while the personal catalogue fails', async () => {
    const { client: current } = productionClient({ personalFails: true })
    render(<AiConnectionsPanel client={current} selectedSection="keys" />)

    const models = await screen.findByRole('region', { name: '可用模型' })
    expect(await within(models).findByText(/个人模型目录读取失败/)).toBeTruthy()
    expect(within(models).getByText('linx', { selector: 'span' })).toBeTruthy()
    expect(within(models).getByText('linx-lite', { selector: 'span' })).toBeTruthy()
    // The declared provider is the secondary source, not a second area.
    expect(within(models).getAllByText('Xpod').length).toBeGreaterThan(0)
    // Read-only: the deployment owns them, so there is no switch, edit or delete.
    expect(within(models).queryByRole('button', { name: /^(启用|停用|编辑|删除) / })).toBeNull()
    // The same search box covers them.
    fireEvent.change(within(models).getByPlaceholderText('搜索模型'), { target: { value: 'linx-lite' } })
    expect(within(models).getByText('linx-lite', { selector: 'span' })).toBeTruthy()
    expect(within(models).queryByText('linx', { selector: 'span' })).toBeNull()
    // There is exactly one model list, not a separate built-in region.
    expect(screen.queryByRole('region', { name: '部署内置模型' })).toBeNull()
  })

  it('keeps the declared models when the host has no key-management capability', async () => {
    const { client: current } = productionClient()
    render(<AiConnectionsPanel client={current} selectedSection="keys" />)

    const models = await screen.findByRole('region', { name: '可用模型' })
    expect(within(models).getByText('linx-lite', { selector: 'span' })).toBeTruthy()
    // The missing capability is a declared absence, not a request failure.
    const notices = screen.queryAllByText(/当前客户端没有 Account 客户端凭据能力/)
    expect(notices).toHaveLength(1)
    expect(screen.queryByRole('button', { name: '新建 Xpod 密钥' })).toBeNull()
    expect(screen.queryByText(/AI Connection request failed/)).toBeNull()
  })

  it('renders a failed directory read as a failure, not as an empty deployment', async () => {
    const { client: base } = productionClient()
    const failing = {
      ...base,
      listBuiltinProviders: vi.fn(async () => {
        throw new AiConnectionsRequestError({ error: 'pod_read_failed' }, 500)
      }),
      // The personal catalogue is fine: the two reads stay independent.
      listModels: vi.fn(async () => [{ id: 'gpt-5', provider: 'openai' as const }]),
    } as unknown as AiConnectionsClient
    render(<AiConnectionsPanel client={failing} selectedSection="keys" />)

    const notice = await screen.findByText(/部署内置模型目录读取失败/)
    expect(notice.closest('[role="alert"]')).not.toBeNull()
    // "We could not read it" must never be shown as "there are none".
    expect(screen.queryByText('当前部署没有内置模型')).toBeNull()
    expect(screen.queryByText('这个客户端无法读取部署内置模型目录')).toBeNull()
    // The personal read still ran on its own and is not reported as broken by
    // this failure; only the directory's own state is an error.
    expect(vi.mocked(failing.listModels!).mock.calls).toHaveLength(1)
    // The directory's error is scoped to its own section: the key surface above
    // it reports no failure, because nothing personal failed.
    const keysSection = screen.getByRole('region', { name: '当前连接' })
    expect(keysSection.querySelector('[role="alert"]')).toBeNull()
    // Once per client: the failing read is not retried by the failure itself.
    expect(vi.mocked(failing.listBuiltinProviders!).mock.calls).toHaveLength(1)
  })

  it('separates a successful empty directory from a failed one', async () => {
    const { client: base } = productionClient()
    const empty = {
      ...base,
      listBuiltinProviders: vi.fn(async () => []),
    } as unknown as AiConnectionsClient
    render(<AiConnectionsPanel client={empty} selectedSection="keys" />)

    expect(await screen.findByText('当前部署没有内置模型')).toBeTruthy()
    expect(screen.queryByText(/部署内置模型目录读取失败/)).toBeNull()
    expect(screen.queryByText('这个客户端无法读取部署内置模型目录')).toBeNull()
  })

  it('does not present a client without the directory surface as an empty directory', async () => {
    const { client: base } = productionClient()
    const legacy = { ...base, listBuiltinProviders: undefined } as unknown as AiConnectionsClient
    render(<AiConnectionsPanel client={legacy} selectedSection="keys" />)

    expect(await screen.findByText('这个客户端无法读取部署内置模型目录')).toBeTruthy()
    // Silence from a client that cannot ask is not an answer that nothing exists.
    expect(screen.queryByText('当前部署没有内置模型')).toBeNull()
  })

  it('lists deployment models while the personal catalogue is still unknown', async () => {
    render(
      <AiGatewayKeysSection
        client={client()}
        builtinDirectory={{
          status: 'ready',
          providers: [{
            id: 'xpod-builtin',
            name: 'Xpod',
            status: 'available',
            models: [{ id: 'linx', provider: 'xpod-builtin', displayName: 'linx' }],
          }],
        }}
      />,
    )
    const models = await screen.findByRole('region', { name: '可用模型' })
    // The personal catalogue has not loaded (the prop is absent): its unknown
    // state must not replace a directory the caller already read.
    expect(within(models).getByText('linx', { selector: 'span' })).toBeTruthy()
    expect(screen.queryByText('Xpod 模型目录尚未就绪')).toBeNull()
  })

  it('keeps a declared but not-ready deployment model listed as unavailable', async () => {
    const current = {
      ...client(),
      listBuiltinProviders: vi.fn(async () => [{
        id: 'xpod-builtin',
        name: 'Xpod',
        status: 'attention' as const,
        models: [
          { id: 'linx', provider: 'xpod-builtin', displayName: 'linx' },
          { id: 'linx-lite', provider: 'xpod-builtin', displayName: 'linx-lite' },
        ],
      }]),
      listModels: vi.fn(async () => [
        { id: 'personal-model', provider: 'openai' as const, displayName: 'Personal' },
      ]),
      listGatewayModels: vi.fn(async () => [
        { id: 'personal-model', provider: 'openai' as const, displayName: 'Personal' },
      ]),
    } as unknown as AiConnectionsClient
    render(<AiConnectionsPanel client={current} selectedSection="keys" />)

    const models = await screen.findByRole('region', { name: '可用模型' })
    // The personal row and the declared rows are one list.
    expect(within(models).getByText('Personal')).toBeTruthy()
    expect(within(models).getByText('linx', { selector: 'span' })).toBeTruthy()
    // Declared, but the deployment says it is not ready: listed honestly, never
    // offered as available (`V06`).
    expect(within(models).getAllByText('已失效')).toHaveLength(2)
    expect(within(models).queryByRole('button', { name: '启用 linx' })).toBeNull()
  })

  it('folds the same deployed model from both endpoints into one read-only row', async () => {
    const toggle = vi.fn()
    render(
      <AiGatewayKeysSection
        client={client()}
        gatewayModels={[
          { id: 'linx-lite', provider: 'xpod-builtin' },
          { id: 'private-chat', provider: 'openai' },
        ]}
        modelSelection={{ isSelected: () => true, toggle }}
        builtinDirectory={{
          status: 'ready',
          providers: [{
            id: 'xpod-builtin',
            name: 'Xpod',
            status: 'available',
            models: [{ id: 'linx-lite', provider: 'xpod-builtin', displayName: 'linx-lite' }],
          }],
        }}
      />,
    )

    const models = await screen.findByRole('region', { name: '可用模型' })
    expect(within(models).getAllByText('linx-lite', { selector: 'span' })).toHaveLength(1)
    expect(within(models).queryByRole('button', { name: '停用 linx-lite' })).toBeNull()
    fireEvent.click(within(models).getByRole('button', { name: '停用 private-chat' }))
    expect(toggle).toHaveBeenCalledWith(expect.objectContaining({ id: 'private-chat' }))
  })

  it('still reports a genuine personal key failure when the capability exists', async () => {
    const { client: base } = productionClient({
      clientCredentials: { list: vi.fn(), create: vi.fn(), revoke: vi.fn() },
    })
    const current = {
      ...base,
      listGatewayKeys: vi.fn(async () => {
        // The real client throws the classified request error; the page must
        // render its sentence and must not call it an unsupported surface.
        throw new AiConnectionsRequestError({ error: 'service_access_missing' }, 403)
      }),
    } as unknown as AiConnectionsClient
    render(<AiConnectionsPanel client={current} selectedSection="keys" />)

    expect(await screen.findByText(/Xpod 尚未获准访问这个 Pod/)).toBeTruthy()
    expect(screen.queryByText(/当前客户端没有 Account 客户端凭据能力/)).toBeNull()
    // The declared models are unaffected by the personal key failure.
    const models = await screen.findByRole('region', { name: '可用模型' })
    expect(within(models).getByText('linx-lite', { selector: 'span' })).toBeTruthy()
  })
})
