// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AddDeviceDialog,
  ConsentResumeBanner,
  ConsentView,
  PodSignIn,
  mergePodProviders,
  readRememberedProviders,
  rememberProvider,
  removeRememberedProvider,
  validateIssuerUrl,
} from '../src/pod-sign-in'

afterEach(cleanup)

describe('validateIssuerUrl and remembered providers', () => {
  it('enforces https under HTTPS apps while allowing loopback http', () => {
    expect(validateIssuerUrl('http://evil.example.com', true)).toEqual({
      ok: false,
      error: expect.stringContaining('HTTPS'),
    })
    expect(validateIssuerUrl('http://localhost:3000/', true)).toEqual({
      ok: true,
      url: 'http://localhost:3000',
      label: 'localhost:3000',
    })
    expect(validateIssuerUrl('http://[::1]:3000', true)).toEqual({
      ok: true,
      url: 'http://[::1]:3000',
      label: '[::1]:3000',
    })
    expect(validateIssuerUrl('http://lan.example.local:3000', false)).toEqual({
      ok: true,
      url: 'http://lan.example.local:3000',
      label: 'lan.example.local:3000',
    })
  })

  it('persists, merges, and removes remembered external providers', () => {
    const store = new Map<string, string>()
    const fakeStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v) },
      removeItem: (k: string) => { store.delete(k) },
      clear: () => store.clear(),
      key: () => null,
      length: 0,
    } as Storage

    rememberProvider({ url: 'https://pod.myhome.dev/', label: 'pod.myhome.dev' }, fakeStorage)
    expect(readRememberedProviders(fakeStorage)).toEqual([
      { url: 'https://pod.myhome.dev', label: 'pod.myhome.dev', builtin: false },
    ])

    const merged = mergePodProviders(
      { url: 'https://id.undefineds.cn', label: 'id.undefineds.cn', builtin: true },
      readRememberedProviders(fakeStorage),
    )
    expect(merged.map((p) => p.url)).toEqual(['https://id.undefineds.cn', 'https://pod.myhome.dev'])

    removeRememberedProvider('https://pod.myhome.dev', fakeStorage)
    expect(readRememberedProviders(fakeStorage)).toEqual([])
  })
})

describe('PodSignIn floating Pod provider dropdown', () => {
  it('supports keyboard ArrowDown/ArrowUp/Escape navigation, inline add validation, and zero page-1 register button', async () => {
    const onSelectProvider = vi.fn()
    const onAddProvider = vi.fn().mockResolvedValue({ ok: true })
    const onPrimary = vi.fn()

    render(
      <PodSignIn
        app={{ name: 'LinX' }}
        state={{ kind: 'choose-service' }}
        providers={[
          { url: 'https://id.undefineds.cn', label: 'id.undefineds.cn', builtin: true },
          { url: 'https://pod.myhome.dev', label: 'pod.myhome.dev', builtin: false },
        ]}
        selectedProviderUrl="https://id.undefineds.cn"
        appIsHttps
        onSelectProvider={onSelectProvider}
        onAddProvider={onAddProvider}
        onPrimary={onPrimary}
      />,
    )

    // No registration link on Stage 1 provider chooser.
    expect(screen.queryByRole('button', { name: /注册/ })).toBeNull()

    const trigger = screen.getByRole('button', { name: /Pod 供应商/ })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')

    const options = screen.getAllByRole('option')
    expect(options).toHaveLength(2)

    // ArrowDown moves real DOM focus across listbox options.
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(options[0])
    fireEvent.keyDown(options[0]!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(options[1])

    // Escape closes popover and restores focus to trigger.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(trigger)

    // Reopen and verify non-loopback http:// rejection under HTTPS app.
    fireEvent.click(trigger)
    const input = screen.getByPlaceholderText('输入其他 Pod 供应商地址…')
    fireEvent.change(input, { target: { value: 'http://evil.example.com' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))
    expect(screen.getByRole('alert').textContent).toContain('HTTPS')
    expect(onAddProvider).not.toHaveBeenCalled()

    // Valid loopback http://localhost:3000 calls onAddProvider.
    fireEvent.change(input, { target: { value: 'http://localhost:3000' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))
    await waitFor(() => expect(onAddProvider).toHaveBeenCalledWith('http://localhost:3000'))
  })
})

describe('ConsentView offline storage convenience without blocking Allow', () => {
  it('keeps Allow enabled when selected WebID storage is offline and offers inline Start', () => {
    const onWakeStorage = vi.fn()
    const onApprove = vi.fn()
    render(
      <ConsentView
        serviceName="id.undefineds.cn"
        app={{ name: 'LinX', host: 'linx.undefineds.co', verified: true }}
        webIds={[
          {
            id: 'edge',
            displayName: 'Alice Edge',
            shortName: 'macbook.edge/alice',
            storage: { kind: 'edge', label: 'MacBook Pro' },
            storageOnline: false,
            onWakeStorage,
          },
        ]}
        selectedWebId="edge"
        scopes={[{ id: 'offline_access', label: '长期保持登录（离线时可自动刷新令牌）' }]}
        rememberChoice={false}
        onSelectWebId={() => {}}
        onRememberChange={() => {}}
        onApprove={onApprove}
        onDeny={() => {}}
      />,
    )

    expect(screen.getByText('长期保持登录（离线时可自动刷新令牌）')).toBeTruthy()
    const allowBtn = screen.getByRole('button', { name: '允许' }) as HTMLButtonElement
    expect(allowBtn.disabled).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: '启动' }))
    expect(onWakeStorage).toHaveBeenCalledTimes(1)
    fireEvent.click(allowBtn)
    expect(onApprove).toHaveBeenCalledTimes(1)
  })
})

describe('ConsentResumeBanner expired state & AddDeviceDialog immediate local+LAN skip', () => {
  it('renders state-accurate expired copy on ConsentResumeBanner for podReady false vs true', () => {
    const onRestart = vi.fn()
    const { rerender } = render(
      <ConsentResumeBanner
        app={{ name: 'LinX' }}
        podReady={false}
        expired
        onContinue={() => {}}
        onRestart={onRestart}
        onCancel={() => {}}
      />,
    )
    expect(screen.getByRole('status').textContent).toContain('尚未创建 Pod')
    fireEvent.click(screen.getByRole('button', { name: '返回 LinX 重新登录' }))
    expect(onRestart).toHaveBeenCalledTimes(1)

    rerender(
      <ConsentResumeBanner
        app={{ name: 'LinX' }}
        podReady
        expired
        onContinue={() => {}}
        onRestart={onRestart}
        onCancel={() => {}}
      />,
    )
    expect(screen.getByRole('status').textContent).toContain('Pod 已创建完成')
  })

  it('allows skipping network check immediately when local and LAN pass even while WAN is checking', () => {
    const onNetworkDone = vi.fn()
    render(
      <AddDeviceDialog
        open
        onOpenChange={() => {}}
        step={2}
        origin="picker"
        network={{
          checks: { local: 'ok', lan: 'ok', wan: 'checking' },
          tunnels: [],
          fieldValues: {},
          onSelectTunnel: () => {},
          onFieldChange: () => {},
          onEnable: () => {},
          onRecheck: () => {},
        }}
        onNetworkDone={onNetworkDone}
        onFinish={() => {}}
      />,
    )
    const skipBtn = screen.getByRole('button', { name: '跳过，稍后设置' }) as HTMLButtonElement
    expect(skipBtn.disabled).toBe(false)
    fireEvent.click(skipBtn)
    expect(onNetworkDone).toHaveBeenCalledTimes(1)
  })
})
