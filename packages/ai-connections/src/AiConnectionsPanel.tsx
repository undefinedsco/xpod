import { ordinaryModelSelectionWrites } from './ordinary-model-selection-writes'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  Toaster,
  toast,
} from '@undefineds.co/shared-ui'
import type { AiConnectionsModelSelection } from '@undefineds.co/extension-sdk/web'
import {
  type AiConnectAttempt,
  type AiConnectionsClient,
  type AiBuiltinProviderSummary,
  type AiGatewayModel,
  type AiConnectionsProvider,
  type AiProviderAuthorizationMethod,
  type AiProviderCredentialSummary,
  type AiProviderConnectionSummary,
  type AiProviderOffering,
  type AiProviderSummary,
  type DiscoveredProviderModel,
} from './contract/ai-connections-client'
import {
  PROVIDERS,
  type AiConnectionsWorkspaceSection,
  type AiProviderDefinition,
  type ProviderProductState,
} from './controller'
import { aiConnectionsErrorMessage } from './error-wording'
import { offeringTitle } from './offering-label'
import {
  AiProviderCard,
  type ProviderConnectionState,
} from './AiProviderCard'
import type {
  AiOfferingActionError,
  AiOfferingQuotaState,
} from './AiCredentialPoolSection'
import {
  AiModelEditorDialog,
  type AiModelEditorValue,
} from './AiModelEditorDialog'
import { AiGatewayKeysSection } from './AiGatewayKeysSection'
import {
  type AiClientConfigurationBridge,
} from './AiClientConfigurationSection'
import type { BuiltinDirectoryState } from './AiBuiltinProvidersSection'
import { credentialCarriers, withLiveCredentials, type CredentialRow } from './collections'
import { modelCatalogId, withCatalogModelId } from './AiModelCatalog'
import type { GatewayModelSelection } from './AiGatewayModelsSection'
import { useModelCatalog } from './useModelCatalog'

const EMPTY_PROVIDER_SUMMARIES: Partial<Record<AiConnectionsProvider, AiProviderConnectionSummary>> = {}
const EMPTY_PROVIDER_PRODUCTS: Partial<Record<AiConnectionsProvider, AiProviderSummary>> = {}
const EMPTY_MODELS: AiGatewayModel[] = []

interface ModelDiscoveryMergeScope {
  markMissing: boolean
  offeringId?: string
  credentialId?: string
}

export interface AiConnectionsPanelProps {
  client: AiConnectionsClient
  onAuthorizeService?: () => Promise<void>
  /** Disable when the embedding application already renders shared-ui Toaster. */
  renderToaster?: boolean
  /** Reveals read-only interface addresses (design §4.1); off by default. */
  developerMode?: boolean
  openExternal?: (url: string) => void | Promise<void>
  clientConfigurationBridge?: AiClientConfigurationBridge
  selectedSection?: AiConnectionsWorkspaceSection
  selectedProvider?: AiConnectionsProvider
  selectedCredentialId?: string
  /** Every connection in the selected custom service group, when one is selected. */
  selectedCredentialIds?: string[]
  /** Shared group title, so the card names the same service as the sidebar. */
  selectedGroupName?: string
  providerSummaries?: Partial<Record<AiConnectionsProvider, AiProviderConnectionSummary>>
  providerProducts?: Partial<Record<AiConnectionsProvider, AiProviderSummary>>
  providerLoadError?: string
  providerLoading?: boolean
  onProviderStateChange?: (
    provider: AiConnectionsProvider,
    state: ProviderProductState,
  ) => void
  onModelSelectionChange?: (
    provider: AiConnectionsProvider,
    modelIds: string[],
  ) => void
  /**
   * Advances when a watched Pod table document changed; the page re-reads the
   * tables it renders through its existing loaders.
   */
  liveRevision?: number
  /**
   * Live rows of the credentials table, when the host exposes a collection.
   *
   * Present, every credential list the page renders is rebuilt from these rows
   * (including optimistic writes) instead of from the summary the store read, so
   * one table has one owner. The store's summaries stay the enrichment source
   * for the attributes the descriptor cannot project.
   */
  liveCredentialRows?: readonly CredentialRow[]
}

export function AiConnectionsPanel({
  client,
  onAuthorizeService,
  renderToaster = true,
  developerMode = false,
  openExternal = openExternalUrl,
  clientConfigurationBridge,
  selectedSection = 'provider',
  selectedProvider,
  selectedCredentialId,
  selectedCredentialIds,
  selectedGroupName,
  providerSummaries: providerSummariesInput = EMPTY_PROVIDER_SUMMARIES,
  providerProducts = EMPTY_PROVIDER_PRODUCTS,
  providerLoadError,
  providerLoading = false,
  onProviderStateChange,
  onModelSelectionChange,
  liveRevision = 0,
  liveCredentialRows,
}: AiConnectionsPanelProps) {
  const activeClient = useRef<AiConnectionsClient | undefined>(undefined)
  useLayoutEffect(() => {
    activeClient.current = client
    return () => { activeClient.current = undefined }
  }, [client])
  const [connectionStates, setConnectionStates] = useState<{
    source: Partial<Record<AiConnectionsProvider, AiProviderConnectionSummary>>
    states: Record<string, ProviderConnectionState>
  }>({ source: {}, states: {} })
  const [gatewayCatalogVersion, setGatewayCatalogVersion] = useState(0)
  const personalCatalog = useModelCatalog(client, client.listModels, liveRevision)
  const { models: gatewayModels, state: gatewayCatalogState } = useModelCatalog(
    client, client.listGatewayModels, gatewayCatalogVersion,
  )
  const { reload: reloadPersonalCatalog } = personalCatalog
  const models = personalCatalog.models ?? EMPTY_MODELS
  const [selectionOverrides, setSelectionOverrides] = useState<{
    client: AiConnectionsClient
    source: Partial<Record<AiConnectionsProvider, AiProviderSummary>>
    ids: Partial<Record<AiConnectionsProvider, string[]>>
  }>(() => ({ client, source: providerProducts, ids: {} }))
  const [modelSelectionStatus, setModelSelectionStatus] = useState<Partial<Record<AiConnectionsProvider, 'saving' | 'saved' | 'error'>>>({})
  const [attempts, setAttempts] = useState<Record<string, AiConnectAttempt | undefined>>({})
  const [attemptOfferingIds, setAttemptOfferingIds] = useState<Partial<Record<AiConnectionsProvider, string>>>({})
  const [apiKeyInputs, setApiKeyInputs] = useState<Record<string, string>>({})
  const [baseUrlDrafts, setBaseUrlDrafts] = useState<{
    source: Partial<Record<AiConnectionsProvider, AiProviderConnectionSummary>>
    values: Record<string, string>
  }>({ source: {}, values: {} })
  const [busyProviders, setBusyProviders] = useState<Record<string, boolean>>({})
  const [providerErrors, setProviderErrors] = useState<Record<string, AiOfferingActionError | undefined>>({})
  const [quotas, setQuotas] = useState<Partial<Record<
    AiConnectionsProvider,
    Partial<Record<string, AiOfferingQuotaState>>
  >>>({})
  const [verifyingProviders, setVerifyingProviders] = useState<Record<string, boolean>>({})
  const [groupSyncBusy, setGroupSyncBusy] = useState(false)
  const [modelEditor, setModelEditor] = useState<{
    provider: AiConnectionsProvider
    model?: AiGatewayModel
  }>()
  const [modelEditorError, setModelEditorError] = useState<string>()
  const [modelEditorSaving, setModelEditorSaving] = useState(false)
  const [productOverrides, setProductOverrides] = useState<{
    client: AiConnectionsClient
    values: typeof EMPTY_PROVIDER_PRODUCTS
  }>()
  const providerProductOverrides = productOverrides?.client === client ? productOverrides.values : EMPTY_PROVIDER_PRODUCTS
  const setProviderProductOverrides = useCallback((update: (previous: typeof EMPTY_PROVIDER_PRODUCTS) => typeof EMPTY_PROVIDER_PRODUCTS) => {
    setProductOverrides((previous) => activeClient.current === client ? {
      client, values: update(previous?.client === client ? previous.values : EMPTY_PROVIDER_PRODUCTS),
    } : previous)
  }, [client])
  const pollingGeneration = useRef(0)
  const modelSelectionGeneration = useRef<Partial<Record<AiConnectionsProvider, number>>>({})
  const pendingMemberSelection = useRef<{ client: AiConnectionsClient } | undefined>(undefined)
  /**
   * Credentials come from the live rows whenever the host has a collection for
   * that table; the store's own list is only the enrichment carrier, and an
   * override produced by a mutation is a projection of those same rows, never an
   * independent read. Everything else about a product (offerings, models,
   * status) still comes from the merged products.
   */
  const mergedProviderProducts = withLiveCredentials(
    {
      ...providerProducts,
      ...providerProductOverrides,
    },
    credentialCarriers(providerProducts, providerProductOverrides),
    liveCredentialRows,
  )
  /**
   * The selected custom service group, applied to every product view.
   *
   * A product refresh (or a mutation override) is a whole-custom-product
   * snapshot; re-scoping it here keeps sibling connections and their models
   * out of the selected group's page no matter which path produced it.
   */
  const effectiveProviderProducts = scopedCustomProviderProducts(
    mergedProviderProducts,
    selectedCredentialIds,
    selectedGroupName,
  )
  const selectedCredentialIdSet = selectedCredentialIds && selectedCredentialIds.length > 0
    ? new Set(selectedCredentialIds)
    : undefined
  const updateConnectionState = useCallback((
    provider: AiConnectionsProvider,
    state: ProviderConnectionState,
  ) => {
    setConnectionStates((current) => ({
      // The override is bound to the summary it was raised against; a fresh
      // summary for this provider (host fix or revoke) supersedes it, while a
      // refresh of another provider leaves it untouched.
      source: { ...current.source, [provider]: providerSummariesInput[provider] },
      states: { ...current.states, [provider]: state },
    }))
    onProviderStateChange?.(provider, productStateFromConnection(state))
  }, [onProviderStateChange, providerSummariesInput])

  /**
   * The connection state to render: a local pending/failed override while the
   * summary it was raised against is still current, otherwise the summary's own
   * projection.
   */
  const connectionStateFor = (
    provider: AiConnectionsProvider,
  ): ProviderConnectionState | undefined => {
    const summary = providerSummariesInput[provider]
    const local = connectionStates.source[provider] === summary
      ? connectionStates.states[provider]
      : undefined
    return local ?? summaryConnectionState(summary)
  }

  /**
   * The Base URL a provider's input shows and its submit sends: a local draft
   * while the summary it was typed against is still current, otherwise the
   * summary's own endpoint. Both the field and `saveApiKey` share this so the
   * displayed and submitted values cannot diverge.
   */
  const baseUrlFor = (provider: AiConnectionsProvider): string => {
    const summary = providerSummariesInput[provider]
    const draft = baseUrlDrafts.source[provider] === summary
      ? baseUrlDrafts.values[provider]
      : undefined
    return draft ?? summary?.baseUrl ?? ''
  }

  // Connection status, base URLs, and the model selection are projections of the
  // props plus the user's local overrides; none of them is mirrored into state,
  // so no effect has to copy props.

  useEffect(() => () => { pollingGeneration.current += 1 }, [client, liveRevision])

  /**
   * The deployment's declared read-only directory, on its own request.
   *
   * It must not share a promise with `listProviders`/`listModels`: a Pod read
   * that fails (or a personal catalogue that is simply empty) says nothing about
   * what the deployment itself offers, and coupling them is exactly how a real
   * built-in row disappeared from the page. The four outcomes stay distinct —
   * unsupported / loading / failed / ready — because a failed read must never be
   * rendered as "there are none", and a personal failure must stay its own
   * message.
   */
  const [builtinSnapshot, setBuiltinSnapshot] = useState<{ client: AiConnectionsClient; state: BuiltinDirectoryState }>()
  const builtinDirectory: BuiltinDirectoryState = builtinSnapshot?.client === client
    ? builtinSnapshot.state
    : { status: client.listBuiltinProviders ? 'loading' : 'unsupported' }
  useEffect(() => {
    const read = client.listBuiltinProviders
    if (!read) return
    let active = true
    void read.call(client)
      .then((providers) => {
        if (active) setBuiltinSnapshot({ client, state: { status: 'ready', providers } })
      })
      .catch((cause: unknown) => {
        if (active) setBuiltinSnapshot({ client, state: { status: 'failed', message: aiConnectionsErrorMessage(cause) } })
      })
    // A response for a replaced client (or an unmounted page) is never adopted.
    return () => { active = false }
    // The directory is deployment-wide and static, so it follows the client
    // only: a Pod write must not cost a second read of a fact it cannot change.
  }, [client])

  const setBusy = (provider: AiConnectionsProvider, value: boolean) => {
    setBusyProviders((current) => ({ ...current, [provider]: value }))
  }

  const setProviderError = (
    provider: AiConnectionsProvider,
    value?: string,
    offeringId?: string,
    authorization?: AiOfferingActionError['authorization'],
  ) => {
    setProviderErrors((current) => ({
      ...current,
      [provider]: value ? { message: value, offeringId, authorization } : undefined,
    }))
  }

  const openAttemptUrl = useCallback(async (attempt: AiConnectAttempt) => {
    const target = attempt.verificationUriComplete
      ?? attempt.authorizationUrl
      ?? attempt.verificationUri
    if (target) await openExternal(target)
  }, [openExternal])

  const beginApiKey = async (provider: AiConnectionsProvider, offeringId?: string, authorizationMethodId?: string) => {
    setBusy(provider, true)
    setProviderError(provider)
    setAttemptOfferingIds((current) => ({ ...current, [provider]: offeringId }))
    try {
      const attempt = offeringId
        ? await client.beginConnect(provider, 'browserAssistedApiKey', { offeringId, authorizationMethodId })
        : await client.beginConnect(provider, 'browserAssistedApiKey')
      setAttempts((current) => ({ ...current, [provider]: attempt }))
      const pending = isPendingAttempt(attempt.status)
      updateConnectionState(
        provider,
        pending ? 'pending' : attempt.status === 'completed' ? 'configured' : 'failed',
      )
      if (!pending && attempt.status !== 'completed') {
        setProviderError(provider, attempt.message ?? connectFailureMessage(attempt.status), offeringId, { mode: 'browserAssistedApiKey', authorizationMethodId })
        return
      }
      await openAttemptUrl(attempt)
    } catch (error) {
      updateConnectionState(provider, 'failed')
      setProviderError(provider, errorMessage(error), offeringId, { mode: 'browserAssistedApiKey', authorizationMethodId })
    } finally {
      setBusy(provider, false)
    }
  }

  /**
   * The provider-level browser entry the legacy connect path still calls.
   *
   * Which ways in exist is offering data, so a definition can no longer name a
   * mode; the only mode left at this level is the API-key flow, which is what
   * this handler starts.
   */
  const beginBrowserConnect = async (definition: AiProviderDefinition) => {
    await beginApiKey(definition.id)
  }

  const beginOfferingConnect = async (
    provider: AiConnectionsProvider,
    offering: AiProviderOffering,
    mode: AiConnectAttempt['mode'],
    method?: AiProviderAuthorizationMethod,
    credentialId?: string,
  ) => {
    if (mode === 'browserAssistedApiKey') {
      await beginApiKey(provider, offering.id, method?.id)
      return
    }
    await beginConnectMode(provider, mode, offering.id, method?.id, credentialId)
  }

  const beginConnectMode = async (
    provider: AiConnectionsProvider,
    mode: AiConnectAttempt['mode'],
    offeringId?: string,
    authorizationMethodId?: string,
    credentialId?: string,
  ) => {
    if (mode === 'connectUnsupported') return
    setBusy(provider, true)
    setProviderError(provider)
    setAttemptOfferingIds((current) => ({ ...current, [provider]: offeringId }))
    const generation = pollingGeneration.current + 1
    pollingGeneration.current = generation
    try {
      const attempt = await client.beginConnect(provider, mode, {
        offeringId, authorizationMethodId, ...(credentialId ? { credentialId } : {}),
      })
      setAttempts((current) => ({ ...current, [provider]: attempt }))
      if (!isPendingAttempt(attempt.status)) {
        const connected = attempt.status === 'completed'
        if (connected) await completeOAuthConnect(provider)
        else updateConnectionState(provider, 'failed')
        if (!connected) {
          setProviderError(provider, attempt.status === 'unsupported'
            ? '当前部署未启用账号授权'
            : attempt.message ?? connectFailureMessage(attempt.status), offeringId, { mode, authorizationMethodId })
        }
        setBusy(provider, false)
        return
      }
      updateConnectionState(provider, 'pending')
      await openAttemptUrl(attempt)
      void pollDeviceConnect(client, provider, attempt, generation, pollingGeneration, {
        onAttempt: (next) => setAttempts((current) => ({ ...current, [provider]: next })),
        onConnected: () => completeOAuthConnect(provider),
        onFailed: (message) => {
          updateConnectionState(provider, 'failed')
          setProviderError(provider, message, offeringId, { mode, authorizationMethodId })
        },
        onFinished: () => setBusy(provider, false),
      })
    } catch (error) {
      updateConnectionState(provider, 'failed')
      setProviderError(provider, errorMessage(error), offeringId, { mode, authorizationMethodId })
      setBusy(provider, false)
    }
  }

  const completeOAuthConnect = async (provider: AiConnectionsProvider) => {
    // Poll completion persisted the connection at its owning store.
    updateConnectionState(provider, 'connected')
    try {
      const product = (await client.listProviders()).find((item) => item.id === provider)
      if (product) {
        setProviderProductOverrides((current) => ({ ...current, [provider]: product }))
      }
    } catch (error) {
      setProviderError(provider, `账号已连接，连接信息刷新失败：${errorMessage(error)}`)
    }
  }

  const cancelConnect = async (
    provider: AiConnectionsProvider,
    attempt: Pick<AiConnectAttempt, 'attemptId' | 'state' | 'signature' | 'offeringId'> & Partial<Pick<AiConnectAttempt, 'mode'>>,
  ) => {
    pollingGeneration.current += 1
    setBusy(provider, false)
    setAttempts((current) => ({ ...current, [provider]: undefined }))
    setAttemptOfferingIds((current) => ({ ...current, [provider]: undefined }))
    updateConnectionState(provider, 'failed')
    try {
      await client.cancelConnect?.(provider, attempt)
      setProviderError(provider, '连接已取消')
    } catch (error) {
      setProviderError(provider, errorMessage(error))
    }
  }

  const saveApiKey = async (definition: AiProviderDefinition) => {
    const apiKey = apiKeyInputs[definition.id]?.trim()
    const baseUrl = baseUrlFor(definition.id)
    const attempt = attempts[definition.id]
    if (!apiKey || !attempt) return
    setBusy(definition.id, true)
    setProviderError(definition.id)
    try {
      const result = await client.completeApiKey(definition.id, attempt, apiKey, undefined, baseUrl.trim())
      setAttempts((current) => ({ ...current, [definition.id]: result }))
      setApiKeyInputs((current) => ({ ...current, [definition.id]: '' }))
      updateConnectionState(definition.id, 'configured')
      toast({ description: 'API Key 已保存' })
    } catch (error) {
      setProviderError(definition.id, errorMessage(error))
      updateConnectionState(definition.id, 'failed')
    } finally {
      setBusy(definition.id, false)
    }
  }

  const disconnect = async (provider: AiConnectionsProvider, credentialId?: string) => {
    const offeringId = credentialId
      ? effectiveProviderProducts[provider]?.credentials.find((credential) => credential.id === credentialId)?.offeringId
      : undefined
    setBusy(provider, true)
    setProviderError(provider)
    try {
      await client.disconnect(provider, credentialId)
      setAttempts((current) => ({ ...current, [provider]: undefined }))
      setAttemptOfferingIds((current) => ({ ...current, [provider]: undefined }))
      setQuotas((current) => ({
        ...current,
        [provider]: offeringId
          ? { ...current[provider], [offeringId]: undefined }
          : undefined,
      }))
      if (credentialId) {
        setProviderProductOverrides((current) => ({
          ...current,
          [provider]: providerProductWithoutCredential(
            effectiveProviderProducts[provider],
            provider,
            credentialId,
          ),
        }))
        toast({ description: '已从当前 Pod 移除账号' })
      } else {
        updateConnectionState(provider, 'disconnected')
        toast({ description: '已断开连接' })
      }
    } catch (error) {
      setProviderError(provider, errorMessage(error), offeringId)
    } finally {
      setBusy(provider, false)
    }
  }

  const mergeProviderCredential = (
    provider: AiConnectionsProvider,
    credential: AiProviderCredentialSummary,
  ) => {
    setProviderProductOverrides((current) => ({
      ...current,
      [provider]: providerProductWithCredential(
        effectiveProviderProducts[provider],
        provider,
        credential,
      ),
    }))
    updateConnectionState(provider, credential.authMode === 'apiKey' || credential.authMode === 'local'
      ? 'configured'
      : 'connected')
  }

  const syncProviderModels = async (
    provider: AiConnectionsProvider,
    input?: { offeringId?: string; credentialId?: string },
    announceSuccess = false,
    failurePrefix = '',
    keepError = false,
  ): Promise<boolean> => {
    setVerifyingProviders((current) => ({ ...current, [provider]: true }))
    if (!keepError) setProviderError(provider)
    try {
      const discovery = input
        ? await client.discoverModels(provider, input)
        : await client.discoverModels(provider)
      setGatewayCatalogVersion((version) => version + 1)
      const product = effectiveProviderProducts[provider]
      const selectedModels = product?.selectedModels ?? []
      const executionHostCredential = product?.credentials.find((credential) =>
        credential.id === input?.credentialId && credential.custody === 'execution-host')
      const sharedOfferingRead = provider !== 'custom' && !executionHostCredential && input?.credentialId
        && product?.credentials.some((credential) => credential.enabled
          && credential.custody !== 'execution-host'
          && credential.id !== input.credentialId
          && (!input.offeringId || credential.offeringId === input.offeringId))
      const mergeScope = {
        ...modelDiscoveryMergeScope(provider, input),
        ...(executionHostCredential ? { credentialId: executionHostCredential.id } : {}),
        ...(discovery.complete === false || sharedOfferingRead ? { markMissing: false } : {}),
      }
      await reloadPersonalCatalog((current, loaded) => {
        const persistedForProvider = loaded?.filter((model) => model.provider === provider)
        const withPersisted = persistedForProvider
          ? mergeDiscoveredModels(current, provider, persistedForProvider, mergeScope)
          : current
        return markMissingSelectedModelsUnavailable(
          mergeDiscoveredModels(withPersisted, provider, discovery.models, mergeScope),
          provider,
          selectedModels,
          discovery.models,
          mergeScope,
        )
      })
      try {
        const products = await client.listProviders()
        const product = products.find((item) => item.id === provider)
        if (product) {
          setProviderProductOverrides((current) => ({
            ...current,
            [provider]: product,
          }))
        }
      } catch {
        // The model catalog already reflects the discovery result; provider
        // summaries will refresh on the next host/provider reload.
      }
      if (discovery.complete === false) {
        setProviderError(provider, '部分连接同步失败，已保留原有模型目录，可稍后重试。', input?.offeringId)
      } else if (announceSuccess) {
        toast({
          variant: discovery.models.length > 0 ? 'success' : 'default',
          description: discovery.models.length > 0
            ? `连接成功，已同步 ${discovery.models.length} 个模型`
            : '连接成功，但服务商未返回任何模型。请确认该服务支持 /models 接口，或使用「添加模型」手工录入。',
        })
      }
      return true
    } catch (error) {
      const message = errorMessage(error)
      setProviderError(provider, `${failurePrefix}${message}`, input?.offeringId)
      return false
    } finally {
      setVerifyingProviders((current) => ({ ...current, [provider]: false }))
    }
  }

  const createApiKeyCredential = async (
    provider: AiConnectionsProvider,
    offering: AiProviderOffering,
    input: {
      apiKey: string
      label?: string
      baseUrl?: string
      proxyUrl?: string
      priority: number
    },
  ) => {
    setBusy(provider, true)
    setProviderError(provider)
    try {
      const credential = await client.createApiKeyCredential(provider, {
        offeringId: offering.id,
        apiKey: input.apiKey,
        label: input.label,
        baseUrl: input.baseUrl,
        proxyUrl: input.proxyUrl,
        priority: input.priority,
      })
      mergeProviderCredential(provider, credential)
      toast({ description: 'API Key 已添加' })
      await syncProviderModels(provider, {
        offeringId: credential.offeringId,
        credentialId: credential.id,
      })
    } catch (error) {
      const message = errorMessage(error)
      setProviderError(provider, message, offering.id)
      throw new Error(message)
    } finally {
      setBusy(provider, false)
    }
  }

  const createLocalCredential = async (
    provider: AiConnectionsProvider,
    offering: AiProviderOffering,
    method?: AiProviderAuthorizationMethod,
  ) => {
    setBusy(provider, true)
    setProviderError(provider)
    try {
      const localService = offering.kind === 'local'
      const credential = await client.createLocalCredential(provider, {
        offeringId: offering.id,
        authorizationMethodId: method?.id,
        label: offering.label ?? offeringTitle(offering),
        ...(localService ? { baseUrl: offering.endpoints?.[0]?.baseUrl } : {}),
        priority: 10,
      })
      mergeProviderCredential(provider, credential)
      toast({ description: `${offeringTitle(offering)} 已连接` })
      if (offering.modelDiscovery?.strategy !== 'unsupported') {
        await syncProviderModels(provider, {
          offeringId: credential.offeringId,
          credentialId: credential.id,
        }, false, localService ? '本地服务已连接，模型获取失败：' : '订阅已读取，模型获取失败：')
      }
    } catch (error) {
      const message = errorMessage(error)
      setProviderError(provider, message, offering.id)
      throw new Error(message)
    } finally {
      setBusy(provider, false)
    }
  }

  const updateProviderCredential = async (
    provider: AiConnectionsProvider,
    credential: AiProviderCredentialSummary,
    patch: {
      apiKey?: string
      offeringId?: string
      label?: string
      enabled?: boolean
      priority?: number
      baseUrl?: string
      proxyUrl?: string
    },
  ) => {
    setBusy(provider, true)
    setProviderError(provider)
    try {
      const updated = await client.updateProviderCredential(provider, credential.id, {
        expectedVersion: credential.version,
        ...patch,
      })
      mergeProviderCredential(provider, updated)
      toast({ description: '凭证已更新' })
      if (updated.enabled) {
        await syncProviderModels(provider, {
          offeringId: updated.offeringId,
          credentialId: updated.id,
        })
      }
    } catch (error) {
      const message = errorMessage(error)
      setProviderError(provider, message, credential.offeringId)
      throw new Error(message)
    } finally {
      setBusy(provider, false)
    }
  }

  const deleteProviderCredential = async (
    provider: AiConnectionsProvider,
    credential: AiProviderCredentialSummary,
  ) => {
    // Legacy connection summaries use a synthetic id, not a Pod credential id.
    if (credential.id === `${provider}:current` && credential.version === 0) {
      if (effectiveProviderProducts[provider]?.credentials.some((item) => item.id !== credential.id)) {
        setProviderError(provider, '请重新加载连接后再移除旧连接。', credential.offeringId)
        return
      }
      await disconnect(provider)
      return
    }
    setBusy(provider, true)
    setProviderError(provider)
    try {
      await client.deleteProviderCredential(provider, credential.id)
      const product = providerProductWithoutCredential(
        effectiveProviderProducts[provider],
        provider,
        credential.id,
      )
      setProviderProductOverrides((current) => ({
        ...current,
        [provider]: product,
      }))
      updateConnectionState(provider, connectionStateFromProduct(product))
      toast({ description: '凭证已删除' })
    } catch (error) {
      setProviderError(provider, errorMessage(error), credential.offeringId)
    } finally {
      setBusy(provider, false)
    }
  }

  const testProviderCredential = async (
    provider: AiConnectionsProvider,
    credential: AiProviderCredentialSummary,
  ) => {
    setBusy(provider, true)
    setProviderError(provider)
    try {
      const result = await client.testProviderCredential(provider, { credentialId: credential.id })
      const testedCredential = providerCredentialFromTestResult(result)
      setProviderProductOverrides((current) => ({
        ...current,
        [provider]: testedCredential
          ? providerProductWithCredential(effectiveProviderProducts[provider], provider, testedCredential)
          : providerProductWithCredentialHealth(
              effectiveProviderProducts[provider], provider, credential.id, 'healthy',
            ),
      }))
      toast({ variant: 'success', description: '测试通过' })
    } catch (error) {
      const refreshedProduct = (await client.listProviders().catch(() => []))
        .find((candidate) => candidate.id === provider)
      setProviderProductOverrides((current) => ({
        ...current,
        [provider]: refreshedProduct ?? providerProductWithCredentialHealth(
          effectiveProviderProducts[provider], provider, credential.id, 'invalid',
        ),
      }))
      setProviderError(provider, errorMessage(error), credential.offeringId)
    } finally {
      setBusy(provider, false)
    }
  }

  const reorderProviderCredentials = async (
    provider: AiConnectionsProvider,
    offering: AiProviderOffering,
    credentials: AiProviderCredentialSummary[],
    fromIndex: number,
    toIndex: number,
  ) => {
    if (toIndex < 0 || toIndex >= credentials.length) return
    const reordered = [...credentials]
    const [moved] = reordered.splice(fromIndex, 1)
    if (!moved) return
    reordered.splice(toIndex, 0, moved)
    setBusy(provider, true)
    setProviderError(provider)
    try {
      const updatedCredentials: AiProviderCredentialSummary[] = []
      for (const [index, credential] of reordered.entries()) {
        const nextPriority = (index + 1) * 10
        if (credential.priority === nextPriority) {
          updatedCredentials.push(credential)
          continue
        }
        updatedCredentials.push(await client.updateProviderCredential(provider, credential.id, {
          expectedVersion: credential.version,
          priority: nextPriority,
        }))
      }
      setProviderProductOverrides((current) => ({
        ...current,
        [provider]: providerProductWithCredentialList(
          effectiveProviderProducts[provider],
          provider,
          offering,
          updatedCredentials,
        ),
      }))
      toast({ description: '顺序已保存' })
    } catch (error) {
      setProviderError(provider, errorMessage(error), offering.id)
    } finally {
      setBusy(provider, false)
    }
  }

  const quotaRequests = useRef(new Set<string>())
  const refreshQuota = async (
    provider: AiConnectionsProvider,
    offering: AiProviderOffering,
    credential?: AiProviderCredentialSummary,
  ) => {
    const credentials = credential ? [credential] : (
      effectiveProviderProducts[provider]?.credentials ?? []
    ).filter((item) => item.enabled && item.offeringId === offering.id)
    await Promise.all(credentials.filter((item) => item.actions === undefined).map(async (item) => {
      const requestKey = `${provider}\0${item.id}`
      if (quotaRequests.current.has(requestKey)) return
      quotaRequests.current.add(requestKey)
      const setQuotaState = (patch: AiOfferingQuotaState) => {
        setQuotas((current) => ({
          ...current,
          [provider]: { ...current[provider], [item.id]: patch },
        }))
      }
      setQuotaState({ busy: true, credentialId: item.id })
      try {
        const quota = await client.quota(provider, true, {
          offeringId: offering.id,
          credentialId: item.id,
          credentialIri: item.id,
        })
        setQuotaState({ quota, busy: false, credentialId: item.id })
      } catch (error) {
        setQuotaState({ busy: false, error: errorMessage(error), credentialId: item.id })
      } finally {
        quotaRequests.current.delete(requestKey)
      }
    }))
  }

  const verifyProvider = async (provider: AiConnectionsProvider) => {
    // A service group discovers each of its connections independently; a
    // non-custom provider (or a custom singleton) stays one discovery.
    const memberIds = provider === 'custom'
      ? selectedCredentialIds ?? (selectedCredentialId ? [selectedCredentialId] : [])
      : []
    if (memberIds.length > 0) {
      setGroupSyncBusy(true)
      let complete = true
      try {
        for (const credentialId of memberIds) {
          // A later member's success must not clear an earlier member's failure.
          complete = await syncProviderModels(provider, { credentialId }, false, '', true) && complete
        }
      } finally {
        setGroupSyncBusy(false)
      }
      if (complete) {
        setProviderError(provider)
        toast({ description: '已同步所选服务的全部连接' })
      }
      return
    }
    await syncProviderModels(provider, undefined, true)
  }

  const reloadModels = useCallback(async () => {
    setGatewayCatalogVersion((version) => version + 1)
    await reloadPersonalCatalog()
  }, [reloadPersonalCatalog])

  const openModelEditor = (provider: AiConnectionsProvider, model?: AiGatewayModel) => {
    setModelEditorError(undefined)
    setModelEditor({ provider, model })
  }

  const saveProviderModel = async (value: AiModelEditorValue) => {
    if (!modelEditor) return
    const editing = Boolean(modelEditor.model)
    setModelEditorSaving(true)
    setModelEditorError(undefined)
    try {
      await client.saveProviderModel(modelEditor.provider, {
        id: value.id,
        displayName: value.name || undefined,
        inputModalities: value.inputModalities.length > 0 ? value.inputModalities : undefined,
        capabilities: value.capabilities.length > 0 ? value.capabilities : undefined,
      })
      setModelEditor(undefined)
      toast({ description: editing ? '模型已更新' : '模型已添加' })
      await reloadModels()
    } catch (error) {
      setModelEditorError(errorMessage(error))
    } finally {
      setModelEditorSaving(false)
    }
  }

  const deleteProviderModel = async (provider: AiConnectionsProvider, model: AiGatewayModel) => {
    setProviderError(provider)
    try {
      await client.deleteProviderModel(provider, model.id)
      personalCatalog.updateModels((current) => current.filter((item) => !(item.provider === provider && item.id === model.id)))
      toast({ description: '模型已移除' })
      void reloadModels()
    } catch (error) {
      setProviderError(provider, errorMessage(error))
    }
  }

  /**
   * Selection ids a provider currently has, however they were last reported.
   *
   * The local override is only valid for the `providerProducts` snapshot it was
   * written against; a host refresh supersedes it, so the projection always
   * falls back to the authoritative product selection.
   */
  const selectionIdsFor = (provider: AiConnectionsProvider): string[] => {
    const overrides = selectionOverrides.client === client && selectionOverrides.source === providerProducts ? selectionOverrides.ids : {}
    return overrides[provider]
      ?? effectiveProviderProducts[provider]?.selectedModels.map(modelSelectionId)
      ?? []
  }

  const setSelectionOverride = (provider: AiConnectionsProvider, ids: string[]) => {
    setSelectionOverrides((current) => activeClient.current === client ? {
      client, source: providerProducts,
      ids: {
        ...(current.client === client && current.source === providerProducts ? current.ids : {}),
        [provider]: ids,
      },
    } : current)
  }

  const customSelectionMembers = selectedCredentialIds?.length
    ? selectedCredentialIds
    : selectedCredentialId ? [selectedCredentialId] : []

  const catalogForProvider = (provider: AiConnectionsProvider): AiGatewayModel[] => {
    const own = models.filter(model => model.provider === provider)
    return effectiveProviderProducts[provider]?.selectedModelConnectionIds === undefined
      ? own : withOrdinarySelectionReferences(own)
  }

  const handleModelSelectionChange = (provider: AiConnectionsProvider, modelIds: string[]) => {
    const save = client.saveModelSelection
    if (!save) return
    const scopedCustom = provider === 'custom' && customSelectionMembers.length > 0
    const product = effectiveProviderProducts[provider]
    const scopedOrdinary = product?.selectedModelConnectionIds !== undefined
      && product.credentials.some(hasScopedModelSelection)
    const memberScoped = scopedCustom || scopedOrdinary
    if (memberScoped && pendingMemberSelection.current?.client === client) return
    const attempt = { client }
    if (memberScoped) pendingMemberSelection.current = attempt

    const ids = [...new Set(modelIds)]
    const previousIds = selectionIdsFor(provider)
    const generation = (modelSelectionGeneration.current[provider] ?? 0) + 1
    modelSelectionGeneration.current[provider] = generation
    setSelectionOverride(provider, ids)
    setModelSelectionStatus((current) => ({ ...current, [provider]: 'saving' }))
    void (async () => {
      let persisted = new Set(ids)
      let partialFailure: string | undefined
      try {
        const candidates = [
          ...models.filter((model) => model.provider === provider),
          ...(effectiveProviderProducts[provider]?.selectedModels ?? []),
        ]
        if (scopedCustom) {
          const before = new Set(previousIds)
          const writes = customSelectionWrites(customSelectionMembers, candidates, before, persisted)
          const results = await Promise.allSettled(writes.map(async (write) =>
            save.call(client, provider, write.selections, write.memberId)))
          const failures = results.flatMap((result, index) =>
            result.status === 'rejected' ? [{ error: result.reason, write: writes[index]! }] : [])
          if (failures.length > 0) {
            for (const { write } of failures) {
              for (const id of write.changed) {
                if (before.has(id)) persisted.add(id)
                else persisted.delete(id)
              }
            }
            partialFailure = failures.length < writes.length
              ? '部分连接的模型选择保存失败。'
              : errorMessage(failures[0]?.error)
          }
        } else if (scopedOrdinary && product) {
          const outcome = await saveOrdinarySelection({
            product,
            discovered: catalogForProvider(provider),
            before: new Set(previousIds),
            after: persisted,
            refreshDiscovery: async () => (await client.discoverModels(provider)).models
              .map(model => ({ ...model, provider })),
            save: (memberId, selections) => {
              if (activeClient.current !== client || modelSelectionGeneration.current[provider] !== generation) {
                throw new Error('model_selection_session_changed')
              }
              return save.call(client, provider, selections, memberId)
            },
          })
          if (activeClient.current !== client || modelSelectionGeneration.current[provider] !== generation) return
          persisted = new Set(outcome.product.selectedModels.map(modelSelectionId))
          partialFailure = outcome.partialFailure
          setProviderProductOverrides(current => ({ ...current, [provider]: outcome.product }))
          setSelectionOverride(provider, [...persisted])
        } else {
          const selections = ids.map((selectionId): AiConnectionsModelSelection => {
            const model = candidates.find((candidate) => modelSelectionId(candidate) === selectionId)
            return model ? compactModelSelection(model) : { id: selectionId }
          })
          await save.call(client, provider, selections)
        }
        if (activeClient.current !== client || modelSelectionGeneration.current[provider] !== generation) return
        setGatewayCatalogVersion((version) => version + 1)
        setModelSelectionStatus((current) => ({ ...current, [provider]: partialFailure ? 'error' : 'saved' }))
        if (partialFailure) {
          setSelectionOverride(provider, [...persisted])
          toast({ variant: 'destructive', description: partialFailure })
        }
        onModelSelectionChange?.(provider, [...persisted])
      } catch (error) {
        if (activeClient.current !== client || modelSelectionGeneration.current[provider] !== generation) return
        setModelSelectionStatus((current) => ({ ...current, [provider]: 'error' }))
        setSelectionOverride(provider, previousIds)
        onModelSelectionChange?.(provider, previousIds)
        toast({ variant: 'destructive', description: errorMessage(error) })
      } finally {
        if (pendingMemberSelection.current === attempt) pendingMemberSelection.current = undefined
      }
    })()
  }

  /**
   * The key a gateway row is selected under.
   *
   * The projection names a model by its id; the Pod stores the selection as the
   * model's resource URI. Selecting by the bare id would therefore compare
   * unequal against everything already stored and resolve to a resource the
   * write cannot find, so the row's own id is used whenever the account has one.
   */
  const gatewaySelectionId = (model: AiGatewayModel): string => {
    const stored = catalogForProvider(model.provider).find((candidate) =>
      modelCatalogId(candidate) === modelCatalogId(model))
    return stored ? modelSelectionId(stored) : modelSelectionId(model)
  }

  /** The gateway list switches the same selection the provider pages switch. */
  const gatewayModelSelection: GatewayModelSelection = {
    isSelected: (model) => selectionIdsFor(model.provider).includes(gatewaySelectionId(model)),
    toggle: (model) => {
      const current = selectionIdsFor(model.provider)
      const selectionId = gatewaySelectionId(model)
      void handleModelSelectionChange(
        model.provider,
        current.includes(selectionId)
          ? current.filter((id) => id !== selectionId)
          : [...current, selectionId],
      )
    },
    disabled: !client.saveModelSelection || providerLoading || Boolean(providerLoadError) || personalCatalog.state.status !== 'ready',
  }

  const providerContent = (
      <section>
          {providerLoadError ? (
            <p className="mb-4 rounded-md border border-destructive/30 px-3 py-2 text-sm text-destructive">
              Provider 状态读取失败：{providerLoadError}
            </p>
          ) : null}
          {PROVIDERS.filter((definition) => definition.id === (selectedProvider ?? 'openai')).map((definition) => {
            const providerProduct = effectiveProviderProducts[definition.id]
            const providerModels = mergeProviderModelCatalog(
              catalogForProvider(definition.id).filter((model) => definition.id !== 'custom'
                || (selectedCredentialIdSet
                  ? model.credentialId !== undefined && selectedCredentialIdSet.has(model.credentialId)
                  : !selectedCredentialId || model.credentialId === selectedCredentialId)),
              providerProduct?.selectedModels ?? [],
              gatewayModels ?? [],
            )
            const providerSelectedModelIds = selectionIdsFor(definition.id)
            const cardDefinition = selectedGroupName
              ? { ...definition, name: selectedGroupName }
              : definition
            return (
            <AiProviderCard
              key={definition.id}
              definition={cardDefinition}
              product={providerProduct}
              status={resolvedConnectionState(
                connectionStateFor(definition.id),
                providerProduct,
              )}
              accountLabel={providerSummariesInput[definition.id]?.accountLabel}
              attempt={attempts[definition.id]}
              attemptOfferingId={attemptOfferingIds[definition.id]}
              apiKey={apiKeyInputs[definition.id] ?? ''}
              baseUrl={baseUrlFor(definition.id)}
              busy={Boolean(busyProviders[definition.id] || verifyingProviders[definition.id] || (definition.id === 'custom' && groupSyncBusy))}
              disabled={providerLoading}
              developerMode={developerMode}
              error={providerErrors[definition.id]}
              quotas={quotas[definition.id]}
              models={providerModels}
              modelCatalogState={personalCatalog.state}
              modelSelectionDisabled={gatewayModelSelection.disabled
                || (definition.id === 'custom' && pendingMemberSelection.current?.client === client)}
              selectedModelIds={providerSelectedModelIds}
              modelSelectionStatus={modelSelectionStatus[definition.id]}
              onApiKeyChange={(value) => setApiKeyInputs((current) => ({
                ...current,
                [definition.id]: value,
              }))}
              onBaseUrlChange={(value) => setBaseUrlDrafts((current) => ({
                source: { ...current.source, [definition.id]: providerSummariesInput[definition.id] },
                values: { ...current.values, [definition.id]: value },
              }))}
              onBeginApiKey={() => void beginApiKey(definition.id)}
              onBeginOffering={(offering, mode, method, credentialId) =>
                void beginOfferingConnect(definition.id, offering, mode, method, credentialId)}
              onCancelConnect={(attempt) => void cancelConnect(definition.id, attempt)}
              onBeginBrowser={() => void beginBrowserConnect(definition)}
              onSaveApiKey={() => void saveApiKey(definition)}
              onDisconnect={(credential) => void disconnect(definition.id, credential?.id)}
              onCreateApiKeyCredential={(offering, input) => createApiKeyCredential(definition.id, offering, input)}
              onCreateLocalCredential={(offering, method) => createLocalCredential(definition.id, offering, method)}
              onUpdateCredential={(credential, patch) => updateProviderCredential(definition.id, credential, patch)}
              onDeleteCredential={(credential) => void deleteProviderCredential(definition.id, credential)}
              onTestCredential={(credential) => void testProviderCredential(definition.id, credential)}
              onReorderCredentials={(offering, credentials, fromIndex, toIndex) => void reorderProviderCredentials(
                definition.id,
                offering,
                credentials,
                fromIndex,
                toIndex,
              )}
              onRefreshQuota={(offering, credential) => void refreshQuota(definition.id, offering, credential)}
              verifyPending={Boolean(verifyingProviders[definition.id])}
              onVerify={() => void verifyProvider(definition.id)}
              onAddModel={() => openModelEditor(definition.id)}
              onEditModel={(model) => openModelEditor(definition.id, model)}
              onDeleteModel={(model) => void deleteProviderModel(definition.id, model)}
              onModelSelectionChange={handleModelSelectionChange}
              onDismissError={() => setProviderError(definition.id)}
            />
            )
          })}
      </section>
  )

  const keyContent = (
    <AiGatewayKeysSection
      client={client}
      onAuthorizeService={onAuthorizeService}
      clientConfigurationBridge={clientConfigurationBridge}
      gatewayModels={gatewayModels}
      gatewayCatalogState={gatewayCatalogState}
      personalCatalogState={client.listModels === client.listGatewayModels ? undefined : personalCatalog.state}
      modelSelection={gatewayModelSelection}
      liveRevision={liveRevision}
      builtinDirectory={builtinDirectory}
    />
  )

  return (
    <div
      data-testid="ai-connections-panel"
      className="mx-auto w-full max-w-5xl space-y-10 px-4 py-6 sm:px-8 sm:py-8"
    >
      {renderToaster ? <Toaster /> : null}
      {selectedSection === 'keys' ? keyContent : null}
      {selectedSection === 'provider' ? providerContent : null}
      {selectedSection === 'provider' && modelEditor ? (
        <AiModelEditorDialog
          open
          providerName={modelEditor.provider === selectedProvider && selectedGroupName
            ? selectedGroupName
            : PROVIDERS.find((definition) => definition.id === modelEditor.provider)?.name ?? modelEditor.provider}
          initialValue={modelEditor.model
            ? {
                id: modelEditor.model.id,
                name: modelEditor.model.displayName ?? '',
                inputModalities: modelEditor.model.inputModalities ?? [],
                capabilities: modelEditor.model.capabilities ?? [],
              }
            : undefined}
          error={modelEditorError}
          saving={modelEditorSaving}
          onOpenChange={(open) => {
            if (!open) setModelEditor(undefined)
          }}
          onSave={(value) => void saveProviderModel(value)}
        />
      ) : null}
    </div>
  )
}

/**
 * Re-scope the custom product to one service group.
 *
 * Only the custom product is touched: its name, credentials and selections are
 * limited to the group's members, while every other provider passes through
 * unchanged. No member list means the previous behaviour (whole product).
 */
function scopedCustomProviderProducts(
  products: Partial<Record<AiConnectionsProvider, AiProviderSummary>>,
  memberIds: string[] | undefined,
  groupName: string | undefined,
): Partial<Record<AiConnectionsProvider, AiProviderSummary>> {
  const product = products.custom
  if (!product || !memberIds || memberIds.length === 0) return products
  const ids = new Set(memberIds)
  return {
    ...products,
    custom: {
      ...product,
      ...(groupName ? { name: groupName } : {}),
      credentials: product.credentials.filter((credential) => ids.has(credential.id)),
      selectedModels: product.selectedModels.filter((model) => (
        model.credentialId !== undefined && ids.has(model.credentialId)
      )),
    },
  }
}

function connectionStateFromProduct(product: AiProviderSummary | undefined): ProviderConnectionState {
  if (!product || product.status === 'unconfigured' || product.status === 'unavailable') {
    return 'disconnected'
  }
  if (product.status === 'configured') return 'configured'
  if (product.status === 'attention') return 'reauthRequired'
  const credential = product.credentials.find((candidate) => candidate.enabled)
    ?? product.credentials[0]
  return credential?.authMode === 'oauth' || credential?.authMode === 'deviceCode'
    ? 'connected'
    : 'configured'
}

function summaryConnectionState(
  summary: AiProviderConnectionSummary | undefined,
): ProviderConnectionState | undefined {
  if (!summary) return undefined
  return summary.status === 'connected' && summary.authMode === 'browserAssistedApiKey'
    ? 'configured'
    : summary.status
}

function resolvedConnectionState(
  transientState: ProviderConnectionState | undefined,
  product: AiProviderSummary | undefined,
): ProviderConnectionState {
  if (transientState === 'pending' || transientState === 'failed') return transientState
  return product ? connectionStateFromProduct(product) : transientState ?? 'unknown'
}

async function pollDeviceConnect(
  client: AiConnectionsClient,
  provider: AiConnectionsProvider,
  initial: AiConnectAttempt,
  generation: number,
  generationRef: { current: number },
  callbacks: {
    onAttempt: (attempt: AiConnectAttempt) => void
    onConnected: () => void | Promise<void>
    onFailed: (message: string) => void
    onFinished: () => void
  },
): Promise<void> {
  let attempt = initial
  try {
    while (generationRef.current === generation && isPendingAttempt(attempt.status)) {
      await delay(Math.max(1, attempt.intervalSeconds ?? 2) * 1_000)
      if (generationRef.current !== generation) return
      attempt = { ...attempt, ...await client.pollDevice(provider, attempt) }
      callbacks.onAttempt(attempt)
    }
    if (attempt.status === 'completed') {
      await callbacks.onConnected()
    } else if (generationRef.current === generation) {
      callbacks.onFailed(attempt.message || `连接${attempt.status === 'expired' ? '已过期' : '失败'}`)
    }
  } catch (error) {
    if (generationRef.current === generation) callbacks.onFailed(errorMessage(error))
  } finally {
    if (generationRef.current === generation) callbacks.onFinished()
  }
}

function isPendingAttempt(status: AiConnectAttempt['status']): boolean {
  return status === 'pending' || status === 'authorization_pending' || status === 'slow_down'
}

function connectFailureMessage(status: AiConnectAttempt['status']): string {
  if (status === 'expired') return '连接已过期，请重新开始'
  if (status === 'cancelled') return '连接已取消'
  if (status === 'unsupported') return '当前 Provider 不支持此连接方式'
  return '连接失败'
}

function productStateFromConnection(
  state: ProviderConnectionState,
): ProviderProductState {
  if (state === 'configured') return 'configured'
  if (state === 'connected') return 'connected'
  if (state === 'failed' || state === 'reauthRequired') return 'attention'
  if (state === 'pending') return 'loading'
  return 'unconfigured'
}

function providerProductWithCredential(
  product: AiProviderSummary | undefined,
  provider: AiConnectionsProvider,
  credential: AiProviderCredentialSummary,
): AiProviderSummary {
  const base = product ?? emptyProviderProduct(provider)
  const credentials = sortCredentialsByPriority([
    ...base.credentials.filter((item) => item.id !== credential.id),
    credential,
  ])
  return {
    ...base,
    credentials,
    status: providerStatusFromCredentials(credentials),
  }
}

function providerProductWithoutCredential(
  product: AiProviderSummary | undefined,
  provider: AiConnectionsProvider,
  credentialId: string,
): AiProviderSummary {
  const base = product ?? emptyProviderProduct(provider)
  const credentials = base.credentials.filter((credential) => credential.id !== credentialId)
  return {
    ...base,
    credentials,
    status: providerStatusFromCredentials(credentials),
  }
}

function providerProductWithCredentialHealth(
  product: AiProviderSummary | undefined,
  provider: AiConnectionsProvider,
  credentialId: string,
  health: AiProviderCredentialSummary['health'],
): AiProviderSummary {
  const base = product ?? emptyProviderProduct(provider)
  const credentials = base.credentials.map((credential) => (
    credential.id === credentialId ? { ...credential, health } : credential
  ))
  return {
    ...base,
    credentials,
    status: credentials.some((credential) => credential.enabled && credential.health === 'invalid')
      ? 'attention'
      : providerStatusFromCredentials(credentials),
  }
}

function providerCredentialFromTestResult(value: Record<string, unknown>): AiProviderCredentialSummary | undefined {
  const credential = value.credential
  if (!credential || typeof credential !== 'object') return undefined
  const candidate = credential as Partial<AiProviderCredentialSummary>
  return typeof candidate.id === 'string'
    && typeof candidate.offeringId === 'string'
    && (candidate.authMode === 'oauth' || candidate.authMode === 'deviceCode' || candidate.authMode === 'apiKey' || candidate.authMode === 'local')
    && typeof candidate.version === 'number'
    ? candidate as AiProviderCredentialSummary
    : undefined
}

function providerStatusFromCredentials(
  credentials: AiProviderCredentialSummary[],
): AiProviderSummary['status'] {
  if (credentials.length === 0) return 'unconfigured'
  const enabled = credentials.filter((credential) => credential.enabled)
  if (enabled.length === 0) return 'configured'
  if (enabled.some((credential) => credential.health === 'expired' || credential.health === 'invalid')) {
    return 'attention'
  }
  return 'available'
}

function providerProductWithCredentialList(
  product: AiProviderSummary | undefined,
  provider: AiConnectionsProvider,
  offering: AiProviderOffering,
  updatedCredentials: AiProviderCredentialSummary[],
): AiProviderSummary {
  const base = product ?? emptyProviderProduct(provider)
  const updatedIds = new Set(updatedCredentials.map((credential) => credential.id))
  return {
    ...base,
    offerings: base.offerings.some((item) => item.id === offering.id)
      ? base.offerings
      : [...base.offerings, offering],
    credentials: sortCredentialsByPriority([
      ...base.credentials.filter(
        (credential) => !updatedIds.has(credential.id),
      ),
      ...updatedCredentials,
    ]),
  }
}

function emptyProviderProduct(provider: AiConnectionsProvider): AiProviderSummary {
  return {
    id: provider,
    name: PROVIDERS.find((definition) => definition.id === provider)?.name ?? provider,
    offerings: [],
    credentials: [],
    selectedModels: [],
    status: 'unconfigured',
  }
}

function sortCredentialsByPriority(
  credentials: AiProviderCredentialSummary[],
): AiProviderCredentialSummary[] {
  return [...credentials].sort((left, right) => left.priority - right.priority)
}

function openExternalUrl(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer')
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, milliseconds))
}

function errorMessage(error: unknown): string {
  if (error instanceof TypeError && /failed to fetch|fetch failed|networkerror|load failed/i.test(error.message)) {
    return '暂时无法连接 Xpod，请在连接恢复后确认操作结果，再重试。'
  }
  const message = aiConnectionsErrorMessage(error)
  return message === 'AI Connection request failed. Please try again.'
    ? '请求未完成。请确认 Xpod 正在运行且登录仍有效，然后重试。'
    : message
}

function modelDiscoveryMergeScope(
  provider: AiConnectionsProvider,
  input?: { offeringId?: string; credentialId?: string },
): ModelDiscoveryMergeScope {
  if (provider === 'custom') {
    return input?.credentialId
      ? { markMissing: true, credentialId: input.credentialId }
      : { markMissing: !input }
  }
  return input?.offeringId
    ? { markMissing: true, offeringId: input.offeringId }
    : { markMissing: !input }
}

function mergeDiscoveredModels(
  current: AiGatewayModel[],
  provider: AiConnectionsProvider,
  discovered: Array<DiscoveredProviderModel | AiGatewayModel>,
  scope: ModelDiscoveryMergeScope = { markMissing: false },
): AiGatewayModel[] {
  const discoveredIds = new Set(discovered.map(modelDiscoveryIdentity))
  const merged = current.map((model) => (
    scope.markMissing
    && model.provider === provider
    && !model.custom
    && !discoveredIds.has(modelDiscoveryIdentity(model))
    && (scope.offeringId === undefined || model.offeringId === scope.offeringId)
    && (scope.credentialId === undefined || model.credentialId === scope.credentialId)
      ? compactModel({ ...model, availability: 'unavailable' })
      : model
  ))
  for (const model of discovered) {
    const candidate = model as DiscoveredProviderModel & Partial<AiGatewayModel>
    const persistedCatalogModel = 'provider' in model
    const offeringId = candidate.offeringId
      ?? (persistedCatalogModel ? undefined : scope.offeringId)
    const credentialId = candidate.credentialId
      ?? (persistedCatalogModel ? undefined : scope.credentialId)
    const index = merged.findIndex((item) => {
      if (item.provider !== provider) return false
      if (candidate.resourceId && item.resourceId) {
        return candidate.resourceId === item.resourceId
      }
      if (credentialId !== undefined) {
        return item.id === candidate.id && item.credentialId === credentialId
      }
      if (offeringId !== undefined) {
        return item.id === candidate.id && item.offeringId === offeringId && item.credentialId === undefined
      }
      return item.id === candidate.id && item.offeringId === undefined && item.credentialId === undefined
    })
    if (index === -1) {
      merged.push(compactModel({
        ...candidate,
        id: candidate.id,
        provider,
        availability: candidate.availability ?? 'available',
        ...(offeringId ? { offeringId } : {}),
        ...(credentialId ? { credentialId } : {}),
      }))
    } else {
      merged[index] = compactModel({
        ...merged[index],
        ...candidate,
        provider,
        displayName: candidate.displayName ?? merged[index].displayName,
        availability: candidate.availability ?? 'available',
        ...(offeringId ? { offeringId } : {}),
        ...(credentialId ? { credentialId } : {}),
      })
    }
  }
  return merged
}

function markMissingSelectedModelsUnavailable(
  current: AiGatewayModel[],
  provider: AiConnectionsProvider,
  selectedModels: AiGatewayModel[],
  discovered: DiscoveredProviderModel[],
  scope: ModelDiscoveryMergeScope,
): AiGatewayModel[] {
  if (!scope.markMissing || selectedModels.length === 0) return current
  const discoveredIds = new Set(discovered.map(modelDiscoveryIdentity))
  const merged = [...current]
  for (const selected of selectedModels.filter((model) => model.provider === provider)) {
    if (selected.custom) continue
    if (scope.offeringId !== undefined && selected.offeringId !== scope.offeringId) continue
    if (scope.credentialId !== undefined && selected.credentialId !== scope.credentialId) continue
    if (discoveredIds.has(modelDiscoveryIdentity(selected))) continue
    const selectionId = modelSelectionId(selected)
    const index = merged.findIndex((model) => model.provider === provider && modelSelectionId(model) === selectionId)
    const unavailable = compactModel({ ...selected, availability: 'unavailable' })
    if (index === -1) {
      merged.push(unavailable)
    } else {
      merged[index] = compactModel({
        ...merged[index],
        ...unavailable,
        displayName: merged[index].displayName ?? unavailable.displayName,
      })
    }
  }
  return merged
}

function modelDiscoveryIdentity(model: Pick<DiscoveredProviderModel, 'id' | 'credentialId'>): string {
  return model.credentialId ? JSON.stringify([model.credentialId, model.id]) : model.id
}

/**
 * Fold the discovered catalog and the Pod's pinned selections into one list.
 *
 * Entries are folded onto the model id they name first (`withCatalogModelId`),
 * so a pinned selection which only carries its stored resource reference lands
 * on the catalog row it belongs to instead of being listed a second time. The
 * two rows still keep their own resource ids: the card collects every
 * `selectionId` it sees, so unpicking the model releases all of them.
 *
 * `projection` carries the capability evidence. Capabilities are not Pod data -
 * a row records what was discovered and nothing more - so they are derived from
 * the model id against the provider catalog, and the Gateway projection is that
 * derivation for the models it publishes.
 */
function mergeProviderModelCatalog(
  catalog: AiGatewayModel[],
  selectedModels: AiGatewayModel[],
  projection: AiGatewayModel[] = [],
): AiGatewayModel[] {
  const evidence = new Map<string, AiGatewayModel>()
  for (const model of projection) {
    evidence.set(`${model.provider}\0${modelCatalogId(model)}`, model)
  }
  const withEvidence = (model: AiGatewayModel): AiGatewayModel => {
    if (hasConnectionModelEvidence(model)) return model
    const source = evidence.get(`${model.provider}\0${modelCatalogId(model)}`)
    const capabilities = [...new Set([...(model.capabilities ?? []), ...(source?.capabilities ?? [])])]
    const inputModalities = model.inputModalities ?? source?.inputModalities
    if (capabilities.length === 0 && !inputModalities) return model
    return compactModel({
      ...model,
      ...(capabilities.length > 0 ? { capabilities } : {}),
      ...(inputModalities ? { inputModalities } : {}),
    })
  }
  const merged = catalog.map((model) => withEvidence(withCatalogModelId(model)))
  for (const selectedModel of selectedModels.map(withCatalogModelId)) {
    const index = merged.findIndex((model) => modelSelectionId(model) === modelSelectionId(selectedModel))
    if (index === -1) {
      merged.push(withEvidence(selectedModel))
      continue
    }
    const discovered = merged[index]
    merged[index] = withEvidence(compactModel({
      ...discovered,
      ...selectedModel,
      ...(hasConnectionModelEvidence(discovered) ? {
        modelType: discovered.modelType, capabilities: discovered.capabilities, inputModalities: discovered.inputModalities,
      } : {}),
      displayName: discovered.displayName ?? selectedModel.displayName,
      availability: discovered.availability === 'unavailable'
        ? 'unavailable'
        : selectedModel.availability,
    }))
  }
  return merged
}

function hasConnectionModelEvidence(model: AiGatewayModel): boolean {
  return Boolean(model.credentialId || model.metadata?.sources.some((source) => source.evidence !== undefined))
}

function compactModel(model: AiGatewayModel): AiGatewayModel {
  return Object.fromEntries(
    Object.entries(model).filter(([, value]) => value !== undefined),
  ) as AiGatewayModel
}

function modelSelectionId(model: AiGatewayModel): string {
  return model.resourceId
    ?? (model.offeringId ? `${model.offeringId}:${model.id}` : model.id)
}

function withOrdinarySelectionReferences(
  models: readonly AiGatewayModel[],
  referenceModels = models,
): AiGatewayModel[] {
  const stored = new Map<string, AiGatewayModel[]>()
  for (const model of referenceModels) {
    if (!model.resourceId) continue
    const matches = stored.get(model.id) ?? []
    matches.push(model)
    stored.set(model.id, matches)
  }
  return models.map(model => {
    if (model.resourceId || (!model.credentialId && !model.metadata?.sources.length)) return model
    const refs = new Set(stored.get(model.id)?.flatMap(candidate =>
      candidate.resourceId && (!candidate.offeringId || candidate.offeringId === model.offeringId)
        ? [candidate.resourceId] : [],
    ))
    return refs.size === 1 ? { ...model, resourceId: refs.values().next().value } : model
  })
}

function hasScopedModelSelection(credential: AiProviderCredentialSummary): boolean {
  return credential.custody !== 'execution-host' || Boolean(credential.modelSelectionRef)
}

async function saveOrdinarySelection(input: {
  product: AiProviderSummary
  discovered: AiGatewayModel[]
  before: ReadonlySet<string>
  after: ReadonlySet<string>
  refreshDiscovery(): Promise<AiGatewayModel[]>
  save(memberId: string, models: AiConnectionsModelSelection[]): Promise<void>
}): Promise<{ product: AiProviderSummary; partialFailure?: string }> {
  const { product, before, after } = input
  const members = product.credentials.filter(hasScopedModelSelection)
  const enabled = new Set(members.filter(credential => credential.enabled).map(credential => credential.id))
  const explicit = new Set(product.selectedModelConnectionIds)
  const legacy = product.selectedModels.filter(model => !model.credentialId)
  const previous = new Map(members.map(member => [
    member.id,
    explicit.has(member.id) ? product.selectedModels.filter(model => model.credentialId === member.id)
      : legacy.filter(model => !model.offeringId || model.offeringId === member.offeringId),
  ]))
  const plan = (catalog: readonly AiGatewayModel[]) => ordinaryModelSelectionWrites({
    memberIds: members.map(member => member.id),
    previous,
    discovered: catalog.flatMap(model => {
      if (model.credentialId && !enabled.has(model.credentialId)) return []
      if (!model.metadata) return [model]
      return [{ ...model, metadata: {
        ...model.metadata, sources: model.metadata.sources.filter(source => enabled.has(source.credential)),
      } }]
    }),
    before, after, identify: modelSelectionId,
  })
  let writes: ReturnType<typeof plan>
  try {
    writes = plan(input.discovered)
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'model_selection_member_unknown') throw error
    // A fresh page has the durable catalog rows but no in-memory per-member
    // observation. Resolve the missing scope through normal discovery first.
    const refreshed = await input.refreshDiscovery()
    writes = plan(withOrdinarySelectionReferences(refreshed, [...input.discovered, ...refreshed]))
  }
  const outcomes = await Promise.allSettled(writes.map(write =>
    input.save(write.memberId, write.models.map(compactModelSelection))))
  const failed = outcomes.find(outcome => outcome.status === 'rejected')
  if (failed && outcomes.every(outcome => outcome.status === 'rejected')) throw failed.reason
  const accepted = new Map(writes.flatMap((write, index) => outcomes[index].status === 'fulfilled'
    ? [[write.memberId, write.models] as const] : []))
  for (const memberId of accepted.keys()) explicit.add(memberId)
  const selectedModels = product.selectedModels.filter(model => model.credentialId
    ? !accepted.has(model.credentialId) : members.some(member => !explicit.has(member.id)))
  for (const [memberId, models] of accepted) {
    selectedModels.push(...models.map(model => ({ ...model, credentialId: memberId })))
  }
  return {
    product: { ...product, selectedModels, selectedModelConnectionIds: [...explicit] },
    ...(failed ? { partialFailure: '部分连接的模型选择保存失败。' } : {}),
  }
}

function customSelectionWrites(
  memberIds: string[],
  models: AiGatewayModel[],
  before: Set<string>,
  after: Set<string>,
): Array<{ memberId: string; changed: string[]; selections: AiConnectionsModelSelection[] }> {
  const changes = new Set([...before, ...after].filter((id) => before.has(id) !== after.has(id)))
  const matched = new Set<string>()
  const writes = memberIds.flatMap((memberId) => {
    const own = new Map<string, AiGatewayModel>()
    for (const model of models) {
      if (model.credentialId !== memberId) continue
      const id = modelSelectionId(model)
      if (!own.has(id)) own.set(id, model)
    }

    const changed = [...own].flatMap(([id, model]) => (
      changes.has(id) && (before.has(id) || model.availability !== 'unavailable') ? [id] : []
    ))
    if (changed.length === 0) return []
    for (const id of changed) {
      if (memberIds.length > 1 && matched.has(id)) {
        throw new Error('model_selection_member_unknown')
      }
      matched.add(id)
    }

    // Every write replaces just this member's links. Preserve prior choices
    // that remain selected even when their current discovery was unavailable.
    const selections = [...own].flatMap(([id, model]) => (
      after.has(id) && (before.has(id) || model.availability !== 'unavailable')
        ? [compactModelSelection(model)] : []
    ))
    return [{ memberId, changed, selections }]
  })
  if (matched.size !== changes.size) throw new Error('model_selection_member_unknown')
  return writes
}

function compactModelSelection(model: AiGatewayModel): AiConnectionsModelSelection {
  return {
    id: model.id,
    ...(model.offeringId ? { offeringId: model.offeringId } : {}),
    ...(model.resourceId ? { resourceId: model.resourceId } : {}),
  }
}
