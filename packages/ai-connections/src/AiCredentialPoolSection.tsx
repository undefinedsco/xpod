import { Button, SectionHeader, TooltipProvider } from '@undefineds.co/shared-ui'
import { Plus, Settings2 } from 'lucide-react'
import type {
  AiConnectAttempt,
  AiProviderAuthorizationMethod,
  AiProviderCredentialSummary,
  AiProviderOffering,
  AiProviderSummary,
  AiQuotaSnapshot,
} from './contract/ai-connections-client'
import type {
  AiProviderDefinition,
} from './controller'
import type { ProviderConnectionState } from './AiProviderCard'
import { offeringTitle } from './offering-label'
import {
  authorizationMethodsForOffering,
  connectEntryRank,
  isApiKeyMethod,
  isBrowserConnectMethod,
  isLocalMethod,
  isOAuthMethod,
  isOAuthMode,
  isPendingAttempt,
} from './authorization-methods'
import { credentialDisplayLabel, maskAccountLabel } from './credential-labels'
import { AiQuotaCard } from './AiQuotaCard'
import { AiOfferingDetails } from './AiOfferingDetails'
import { AiAuthorizationActions } from './AiAuthorizationActions'
import { AiConnectDialog } from './AiConnectDialog'
import { AiCredentialRow } from './AiCredentialRow'
import { AiSortableCredentialList } from './AiSortableCredentialList'
import { useAiConnectDialog, type BeginOfferingAuthorization } from './useAiConnectDialog'

export interface AiOfferingActionError {
  message: string
  offeringId?: string
  authorization?: Pick<AiConnectAttempt, 'mode' | 'authorizationMethodId'>
}

export interface AiOfferingQuotaState {
  quota?: AiQuotaSnapshot
  busy: boolean
  error?: string
  credentialId?: string
}

/** Authorization entries retain their offering; the shared key entry opens the key form. */
type ConnectEntry =
  | { key: string; rank: number; authorization: { offering: AiProviderOffering; method: AiProviderAuthorizationMethod } }
  | { key: string; rank: number; apiKeyMethod: AiProviderAuthorizationMethod }

/**
 * The offering's toolbar plus the credential list it acts on. Everything the
 * dialog needs - which form is open, the busy state, the errors - belongs to
 * `useAiConnectDialog`, so the two views of that lifecycle stay in step.
 */
export function AiCredentialPoolSection({
  definition,
  product,
  status,
  accountLabel,
  attempt,
  attemptOfferingId,
  apiKey,
  baseUrl = '',
  busy,
  disabled = false,
  developerMode = false,
  error,
  suppressError = false,
  quotas = {},
  onApiKeyChange,
  onBaseUrlChange,
  onBeginApiKey,
  onBeginOffering,
  onCancelConnect,
  onBeginBrowser,
  onSaveApiKey,
  onDisconnect,
  onCreateApiKeyCredential,
  onCreateLocalCredential,
  onUpdateCredential,
  onDeleteCredential,
  onTestCredential,
  onReorderCredentials,
  onRefreshQuota,
  onDismissError,
}: {
  definition: AiProviderDefinition
  product?: AiProviderSummary
  status: ProviderConnectionState
  accountLabel?: string
  attempt?: AiConnectAttempt
  attemptOfferingId?: string
  apiKey: string
  baseUrl?: string
  busy: boolean
  disabled?: boolean
  developerMode?: boolean
  error?: AiOfferingActionError
  suppressError?: boolean
  quotas?: Partial<Record<string, AiOfferingQuotaState>>
  onApiKeyChange: (value: string) => void
  onBaseUrlChange?: (value: string) => void
  onBeginApiKey: () => void
  onBeginOffering?: BeginOfferingAuthorization
  onCancelConnect?: (attempt: Pick<AiConnectAttempt, 'attemptId' | 'state' | 'signature' | 'offeringId'> & Partial<Pick<AiConnectAttempt, 'mode'>>) => void
  onBeginBrowser: () => void
  onSaveApiKey: () => void
  onDisconnect: (credential?: AiProviderCredentialSummary) => void
  onCreateApiKeyCredential?: (offering: AiProviderOffering, input: {
    apiKey: string
    label?: string
    baseUrl?: string
    proxyUrl?: string
    priority: number
  }) => Promise<void>
  onCreateLocalCredential?: (offering: AiProviderOffering, method?: AiProviderAuthorizationMethod) => Promise<void>
  onUpdateCredential?: (credential: AiProviderCredentialSummary, patch: {
    apiKey?: string
    offeringId?: string
    label?: string
    enabled?: boolean
    priority?: number
    baseUrl?: string
    proxyUrl?: string
  }) => Promise<void>
  onDeleteCredential?: (credential: AiProviderCredentialSummary) => void
  onTestCredential?: (credential: AiProviderCredentialSummary) => void
  onReorderCredentials?: (offering: AiProviderOffering, credentials: AiProviderCredentialSummary[], fromIndex: number, toIndex: number) => void
  onRefreshQuota?: (offering: AiProviderOffering, credential?: AiProviderCredentialSummary) => void
  onDismissError?: () => void
}) {
  const fallbackOfferings: AiProviderOffering[] = [{
    id: 'api-platform',
    label: 'API Key',
    kind: 'api-platform',
    authModes: ['apiKey'],
  }]
  const credentials = product?.credentials ?? []
  const offerings = product?.offerings.length ? product.offerings : fallbackOfferings
  // Keep actual authorization and credential creation together. Console
  // navigation is the provider header's external link, so opening a workbench
  // does not start a credential attempt or duplicate an OAuth action.
  const offeringMethods = offerings.map((offering) => ({
    offering,
    methods: authorizationMethodsForOffering(offering),
  }))
  const apiOfferings = offeringMethods
    .filter((entry) => entry.methods.some((method) => method.lifecycle === 'active' && isApiKeyMethod(method)))
    .map((entry) => entry.offering)
  const apiKeyMethod = offeringMethods
    .flatMap((entry) => entry.methods)
    .find((method) => isApiKeyMethod(method) && !isBrowserConnectMethod(method) && method.lifecycle === 'active' && method.label)
    ?? offeringMethods.flatMap((entry) => entry.methods)
      .find((method) => isApiKeyMethod(method) && !isBrowserConnectMethod(method) && method.label)
  const authorizationEntries = offeringMethods.flatMap((entry) => entry.methods
    .filter((method) => method.label && (isOAuthMethod(method) || isLocalMethod(method)))
    .map((method) => ({ offering: entry.offering, method })))
  const connectEntries: ConnectEntry[] = [
    ...authorizationEntries.map((entry) => ({
      key: `${entry.offering.id}:${entry.method.id}`,
      rank: connectEntryRank(entry.method),
      authorization: entry,
    })),
    ...(apiKeyMethod ? [{ key: 'api-key', rank: connectEntryRank(apiKeyMethod), apiKeyMethod }] : []),
  ].sort((left, right) => left.rank - right.rank)
  const authorizationPending = isPendingAttempt(attempt) && isOAuthMode(attempt?.mode)
  const orderedCredentials = [...credentials].sort((a, b) => a.priority - b.priority)
  const writableCredentials = orderedCredentials.filter(credentialSettingsWritable)
  const quotaBusy = credentials.some((credential) => quotas[credential.id]?.busy)
  const dialog = useAiConnectDialog({
    attempt,
    onDismissError,
    onBeginOffering,
    onBeginBrowser,
    onCreateLocalCredential,
  })

  return (
    <TooltipProvider>
      <section className="space-y-3" aria-label="当前连接">
        <SectionHeader
          level={3}
          className="items-center gap-2"
          titleClassName="flex items-center gap-2 text-sm font-medium text-foreground/90"
          title={<>
            <Settings2 aria-hidden="true" className="h-4 w-4 text-primary" />当前连接
          </>}
          actions={<div data-testid="provider-connect-actions" className="flex flex-wrap items-center justify-end gap-2">
          {credentials.length > 1 ? (
            <Button variant="ghost" size="sm" aria-label={`刷新全部 ${definition.name}额度`}
              disabled={disabled || quotaBusy || !credentials.some((c) => c.enabled) || !onRefreshQuota}
              onClick={() => offerings.forEach((offering) => onRefreshQuota?.(offering))}>
              {quotaBusy ? '查询中' : '刷新全部额度'}
            </Button>
          ) : null}
          {connectEntries.map((item) => {
            if ('authorization' in item) {
              return (
                // Each offering's connect entries are grouped under its own name:
                // the toolbar is ordered by `connectEntryRank`, so without the
                // group the buttons cannot say which offering's authorization a
                // click starts. Styling is reset so the toolbar reads unchanged.
                <fieldset key={item.key} className="m-0 min-w-0 border-0 p-0"
                  aria-label={`${offeringTitle(item.authorization.offering)}快捷接入`}>
                  <AiAuthorizationActions methods={[item.authorization.method]}
                    offering={item.authorization.offering}
                    busy={busy || dialog.saving} disabled={disabled || authorizationPending}
                    onBeginOffering={onBeginOffering ? dialog.beginAuthorization : undefined}
                    onCreateLocalCredential={onCreateLocalCredential ? dialog.beginLocal : undefined} />
                </fieldset>
              )
            }
            return (
              <Button key={item.key} variant="outline" size="sm" className="h-8 gap-1.5 text-xs" aria-label="新建 API Key 连接"
                title={item.apiKeyMethod.lifecycle === 'unavailable' ? item.apiKeyMethod.reason : undefined}
                disabled={busy || dialog.saving || disabled || authorizationPending
                  || item.apiKeyMethod.lifecycle === 'unavailable'
                  || (!product && status === 'pending' && !attempt)} onClick={dialog.beginApiKey}>
                <Plus aria-hidden="true" className="h-3.5 w-3.5" />{item.apiKeyMethod.label}</Button>
            )
          })}
          </div>}
        />
        {offeringMethods.filter(({ offering, methods }) => offering.lifecycle === 'unavailable'
          && !methods.some((method) => method.lifecycle === 'active')).map(({ offering, methods }) => (
          <AiOfferingDetails key={offering.id} offering={offering} methods={methods} developerMode={developerMode} />
        ))}
        {credentials.some((credential) => credential.enabled && (credential.health === 'expired' || credential.health === 'invalid' || credential.lastFailureCode === 'quota_exhausted')) ? <p role="status" className="text-sm text-destructive">{credentials.length} 条里有 {credentials.filter((credential) => credential.enabled && credential.health === 'healthy' && credential.lastFailureCode !== 'quota_exhausted').length} 条已验证可用</p> : null}
        {credentials.some((credential) => credential.enabled && credential.lastFailureCode === 'upstream_unavailable') ?
          <p role="status" className="text-sm text-destructive">连接暂时不可用，请检查网络或稍后重试。</p> : null}
        <div aria-label="凭据列表" className="space-y-2">
          <AiSortableCredentialList credentials={orderedCredentials} disabled={busy || disabled} canMove={credentialSettingsWritable}
            onMove={onReorderCredentials ? (from, to) => {
              const source = orderedCredentials[from]
              const target = orderedCredentials[to]
              const offering = offerings.find((item) => item.id === source?.offeringId)
              const fromIndex = writableCredentials.indexOf(source)
              const toIndex = writableCredentials.indexOf(target)
              if (offering && fromIndex >= 0 && toIndex >= 0) {
                onReorderCredentials(offering, writableCredentials, fromIndex, toIndex)
              }
            } : undefined}>
            {(credential, handle) => {
              const offering = offerings.find((item) => item.id === credential.offeringId)
              if (!offering) return null
              const label = credential.authMode === 'apiKey' ? credentialDisplayLabel(credential)
                : credential.label ? maskAccountLabel(credential.label) : credentialDisplayLabel(credential)
              const state = quotas[credential.id]
              const quotaState = state?.credentialId === credential.id ? state : undefined
              const settingsWritable = credentialSettingsWritable(credential)
              const method = authorizationMethodsForOffering(offering).find((candidate) =>
                candidate.lifecycle === 'active' && candidate.authMode === credential.authMode)
              const revoke = credential.actions?.includes('revoke') || credential.authMode === 'apiKey'
                ? onDeleteCredential : settingsWritable ? onDisconnect : undefined
              return <AiCredentialRow credential={credential} label={label} dragHandle={handle}
                kindLabel={offeringTitle(offering)}
                offering={offering}
                onReconnect={method && (settingsWritable || credential.actions?.includes('reauthorize'))
                  ? () => dialog.beginAuthorization(offering, method.connectMode ?? 'connectUnsupported', method,
                    credential.actions?.includes('reauthorize') ? credential.id : undefined)
                  : undefined}
                busy={busy} disabled={disabled}
                // A row action is a click, not a call site: the failure is already
                // reported through `setProviderError`, so it must not also surface
                // as an unhandled rejection from the button.
                onToggle={settingsWritable && onUpdateCredential
                  ? (current, patch) => { void onUpdateCredential(current, patch).catch(() => undefined) }
                  : undefined}
                onTest={settingsWritable || credential.actions?.includes('test') ? onTestCredential : undefined}
                onEdit={settingsWritable && credential.authMode === 'apiKey' ? () => dialog.beginEdit(credential) : undefined}
                onDelete={revoke ? () => revoke(credential) : undefined}
                deleteAriaLabel={credential.authMode === 'apiKey' ? `删除 ${label}` : `${label} 移除`}
                quota={<AiQuotaCard compact providerName={definition.name} offeringName={offeringTitle(offering)}
                  credentialLabel={credentialDisplayLabel(credential)} multiple={credentials.length > 1}
                  quota={quotaState?.quota} busy={quotaState?.busy ?? false} error={quotaState?.error}
                  paused={!credential.enabled} disabled={disabled || !onRefreshQuota || !settingsWritable}
                  onRefresh={() => onRefreshQuota?.(offering, credential)} />} />
            }}
          </AiSortableCredentialList>
          {!credentials.length ? (
            <p className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
              {accountLabel ? maskAccountLabel(accountLabel) : '尚未添加连接'}
            </p>
          ) : null}
          {credentials.length === 0 && (status === 'configured' || status === 'connected') ? (
            <Button variant="ghost" size="sm" disabled={busy || disabled} onClick={() => onDisconnect()}>
              {status === 'configured' ? '移除配置' : '断开连接'}
            </Button>
          ) : null}
        </div>
        <AiConnectDialog controller={dialog} definition={definition} offerings={offerings} apiOfferings={apiOfferings}
          credentials={credentials} status={status} attempt={attempt} attemptOfferingId={attemptOfferingId}
          apiKey={apiKey} baseUrl={baseUrl} busy={busy} disabled={disabled} error={error}
          onApiKeyChange={onApiKeyChange} onBaseUrlChange={onBaseUrlChange} onBeginApiKey={onBeginApiKey}
          onBeginBrowser={onBeginBrowser} onSaveApiKey={onSaveApiKey} onDisconnect={onDisconnect}
          onUpdateCredential={onUpdateCredential} onCreateApiKeyCredential={onCreateApiKeyCredential}
          onCancelConnect={onCancelConnect} onDismissError={onDismissError} />

        {dialog.error && !dialog.open && dialog.error !== error?.message ? <p role="alert" className="text-sm text-destructive">{dialog.error}</p> : null}
        {error && (error.offeringId ? !dialog.open : !suppressError)
          ? <p role="alert" className="text-sm text-destructive">{error.message}</p> : null}
      </section>
    </TooltipProvider>
  )
}

function credentialSettingsWritable(credential: AiProviderCredentialSummary): boolean {
  return credential.actions === undefined
}
