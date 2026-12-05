// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mountTwoPaneApplet } from '@undefineds.co/extension-sdk/web'
import type { XpodSolidRuntimeValue } from '../solid/XpodSolidRuntime'
import {
  createHostedPlatformModels,
  withHostedPlatformInference,
  type HostedPlatformModels,
  type HostedPlatformOwner,
} from '../solid/hosted-platform-models'
import { createXpodAiConnectionsHost, xpodAiConnectionsApplet } from './ai-connections-host'

/**
 * The product applet host on a Cloud-paired mini, end to end.
 *
 * The real extension slot, the real controller and the real panel are mounted
 * over the real host factory; only the network is a fixture. The Cloud origin
 * answers the declared read-only directory and the Local origin answers the
 * Gateway calls, so a request that went to the wrong origin is visible.
 *
 * What root observed: the settings surface showed `linx`/`linx-lite`, the applet
 * showed only the personal model. The applet's directory read went to the Local
 * Gateway, which cannot answer for the platform. These cases pin the fix and the
 * behaviour that must not change with it.
 */

const PAGE_ORIGIN = window.location.origin
const NODE_ORIGIN = 'https://node.example'
const CLOUD_ORIGIN = 'http://127.0.0.1:41000'
const ISSUER = `${CLOUD_ORIGIN}/`
const WEB_ID = `${NODE_ORIGIN}/alice/profile/card#me`
const POD_URL = `${NODE_ORIGIN}/alice/`
const PERSONAL_MODEL = 'fixture-private'

const DECLARED_DIRECTORY = {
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

interface Fixture {
  mounted: ReturnType<typeof mountTwoPaneApplet>
  requests: Array<{ origin: 'cloud' | 'local' | 'other'; path: string }>
  owner: { current: HostedPlatformOwner }
  cloudDirectoryStatus: () => number
}

function emptyDatabase() {
  return {
    init: vi.fn(async () => undefined),
    select: () => ({ from: () => ({ execute: async () => [] }) }),
  } as never
}

function runtimeWith(fetchImpl: typeof fetch, owner: () => HostedPlatformOwner): XpodSolidRuntimeValue {
  const webId = owner().webId ?? WEB_ID
  const snapshot = { status: 'authenticated' as const, webId }
  return {
    session: {
      fetch: fetchImpl,
      getSnapshot: () => snapshot,
      subscribe: () => () => undefined,
    } as unknown as XpodSolidRuntimeValue['session'],
    pod: {} as XpodSolidRuntimeValue['pod'],
    fetch: fetchImpl,
    state: { status: 'authenticated', webId, podUrl: POD_URL },
    webId,
    podUrl: POD_URL,
    currentPod: { webId, podUrl: POD_URL, database: emptyDatabase(), collections: 'ready' },
    login: vi.fn(async () => undefined),
    logout: vi.fn(async () => undefined),
  } as XpodSolidRuntimeValue
}

function mountProductApplet(options: {
  paired?: boolean
  cloudDirectory?: () => Response
} = {}): Fixture {
  const requests: Fixture['requests'] = []
  const owner = { current: { webId: WEB_ID, issuer: ISSUER } as HostedPlatformOwner }
  let cloudStatus = 200
  // The Cloud origin, reached only through the hosted adapter's signed session
  // fetch. It answers the declared directory and nothing else.
  const cloudFetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    requests.push({ origin: 'cloud', path: url.pathname })
    if (url.origin !== CLOUD_ORIGIN) return new Response('{}', { status: 404 })
    if (url.pathname === '/api/ai/providers') {
      if (options.cloudDirectory) {
        const response = options.cloudDirectory()
        cloudStatus = response.status
        return response
      }
      return Response.json(DECLARED_DIRECTORY)
    }
    return new Response('{}', { status: 404 })
  }) as unknown as typeof fetch
  // The Local Gateway: the personal catalogue, the Pod reads and every
  // management call the page makes.
  const localFetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), PAGE_ORIGIN)
    // The Local Gateway is this deployment: its page origin and the canonical
    // Pod origin are the same server here.
    const local = url.origin === PAGE_ORIGIN || url.origin === NODE_ORIGIN
    requests.push({ origin: local ? 'local' : 'other', path: url.pathname })
    if (url.pathname === '/v1/models') {
      return Response.json({ object: 'list', data: [{ id: PERSONAL_MODEL, owned_by: 'openai' }] })
    }
    if (url.pathname === '/api/ai/providers') {
      // The Local Gateway has no deployment built-in: exactly the answer root
      // observed being rendered as "the applet shows only the personal model".
      return Response.json({ data: [] })
    }
    return new Response(JSON.stringify({ data: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof fetch

  const models: HostedPlatformModels = createHostedPlatformModels({
    authority: { webId: WEB_ID, issuer: ISSUER, apiOrigin: CLOUD_ORIGIN },
    session: { authorizedFetch: cloudFetch, currentOwner: () => owner.current },
  })
  // The product fetch registers the binding the applet host looks up, so this
  // exercises the same wiring the settings page uses, not a test-only shortcut.
  const routed = withHostedPlatformInference(
    localFetch,
    () => (options.paired === false ? undefined : { status: 'ready', models }),
    { localOrigin: PAGE_ORIGIN },
  )
  const host = createXpodAiConnectionsHost(runtimeWith(routed, () => owner.current))
  return {
    mounted: mountTwoPaneApplet(xpodAiConnectionsApplet, host),
    requests,
    owner,
    cloudDirectoryStatus: () => cloudStatus,
  }
}

async function renderModels(fixture: Fixture) {
  render(
    <>
      {fixture.mounted.list}
      <div data-testid="main-header">{fixture.mounted.mainHeader}</div>
      {fixture.mounted.main}
    </>,
  )
  return screen.findByRole('region', { name: '可用模型' })
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('the product applet directory on a Cloud-paired mini', () => {
  it('lists the personal model and both declared read-only models in one table', async () => {
    const fixture = mountProductApplet()
    const models = await renderModels(fixture)

    await waitFor(() => expect(within(models).getByText('linx', { selector: 'span' })).toBeTruthy())
    expect(within(models).getByText('linx-lite', { selector: 'span' })).toBeTruthy()
    // The personal catalogue came from the Local Gateway and is in the SAME
    // list: one region, one search box, one type filter.
    expect(within(models).getByText(PERSONAL_MODEL, { selector: 'span' })).toBeTruthy()
    expect(screen.getAllByRole('region', { name: '可用模型' })).toHaveLength(1)
    // The deployment's rows are read-only: the only actionable row is the
    // personal one, so no switch, edit or delete exists for `linx`/`linx-lite`.
    expect(within(models).getAllByRole('button', { name: /^(启用|停用|编辑|删除) / })
      .map((button) => button.getAttribute('aria-label')))
      .toEqual([`启用 ${PERSONAL_MODEL}`])

    // The declared directory was read from Cloud exactly once, and the Local
    // Gateway was never asked to answer for the platform.
    const directoryReads = fixture.requests.filter((request) => request.path === '/api/ai/providers')
    expect(directoryReads).toEqual([{ origin: 'cloud', path: '/api/ai/providers' }])
    expect(fixture.requests.filter((request) => request.path === '/v1/models' && request.origin === 'local').length)
      .toBeGreaterThan(0)
    expect(fixture.requests.every((request) => request.origin !== 'other')).toBe(true)
  })

  it('keeps the personal catalogue when the hosted directory fails, as its own failure', async () => {
    const fixture = mountProductApplet({
      cloudDirectory: () => Response.json({ error: 'builtin_unavailable' }, { status: 500 }),
    })
    const models = await renderModels(fixture)

    const notice = await screen.findByText(/部署内置模型目录读取失败/)
    expect(notice.closest('[role="alert"]')).not.toBeNull()
    // The personal model is still there, and its own read is not reported as
    // broken by the directory's failure.
    expect(within(models).getByText(PERSONAL_MODEL, { selector: 'span' })).toBeTruthy()
    expect(screen.queryByText(/Provider 状态读取失败/)).toBeNull()
    // "We could not read it" is never shown as "there are none".
    expect(screen.queryByText('当前部署没有内置模型')).toBeNull()
    // One attempt: the failure is not retried by rendering it.
    expect(fixture.requests.filter((request) => request.path === '/api/ai/providers')).toHaveLength(1)
  })

  it('refuses a directory whose owner changed after the page mounted', async () => {
    const fixture = mountProductApplet()
    await renderModels(fixture)
    const client = (fixture.mounted.controller as { client: { listBuiltinProviders?(): Promise<unknown> } }).client
    const before = fixture.requests.filter((request) => request.path === '/api/ai/providers').length

    fixture.owner.current = { webId: 'https://node.example/bob/profile/card#me', issuer: ISSUER }

    await expect(client.listBuiltinProviders!()).rejects.toMatchObject({
      name: 'HostedPlatformRouteError',
      code: 'stale_owner',
    })
    // The check is local: the replaced session's grant is not spent.
    expect(fixture.requests.filter((request) => request.path === '/api/ai/providers')).toHaveLength(before)
  })

  it('keeps a standalone deployment on its own Gateway directory', async () => {
    const fixture = mountProductApplet({ paired: false })
    const models = await renderModels(fixture)

    // No hosted authority: the Local Gateway's own answer is authoritative, so
    // the page reports "none" instead of failing or inventing rows.
    expect(await screen.findByText('当前部署没有内置模型')).toBeTruthy()
    expect(within(models).getByText(PERSONAL_MODEL, { selector: 'span' })).toBeTruthy()
    expect(fixture.requests.filter((request) => request.origin === 'cloud')).toHaveLength(0)
    expect(fixture.requests.filter((request) => request.path === '/api/ai/providers'))
      .toEqual([{ origin: 'local', path: '/api/ai/providers' }])
  })
})
