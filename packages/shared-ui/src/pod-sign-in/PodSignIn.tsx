import { Check, ChevronDown, TriangleAlert, X } from 'lucide-react'
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { Input } from '../input'
import { formatCopy, resolvePodSignInCopy, type PodSignInCopy, type PodSignInLocale } from './copy'
import {
  ActionButton,
  Disclosure,
  Field,
  PodAvatar,
  ScreenLayout,
  SourceMark,
  Spinner,
  outlineButtonClass,
  primaryButtonClass,
  textButtonClass,
  usePastDelay,
} from './parts'
import { validateIssuerUrl, type PodProviderOption } from './provider-registry'
import type { AppIdentity, StorageLocation } from './types'
import { XpodMark } from './XpodMark'
import { cn } from '../utils'

export interface RememberedIdentity {
  displayName: string
  avatarUrl?: string
  /** Drives the avatar corner badge. */
  storage?: StorageLocation
}

export type PodSignInState =
  | { kind: 'restoring'; identity?: RememberedIdentity }
  | { kind: 'remembered'; identity: RememberedIdentity; busy?: boolean }
  | { kind: 'expired'; identity: RememberedIdentity; busy?: boolean }
  | { kind: 'choose-service'; customOpen?: boolean; customError?: string; busy?: boolean }

/** C group: one line above the primary action, plus a replaced primary label. */
export interface PodSignInNotice {
  /** neutral = grey text (e.g. "login cancelled"); warning = with an icon. */
  tone: 'neutral' | 'warning'
  text: string
  /** Replaces the primary button text, e.g. "Retry" or "Start Xpod and enter". */
  primaryLabel?: string
  /** Only expandable in developer mode. */
  developerDetail?: string
}

export interface PodSignInProps {
  app: AppIdentity
  /** Host-supplied logo and optional info; defaults to the application source mark. */
  brand?: ReactNode
  state: PodSignInState
  notice?: PodSignInNotice
  locale?: PodSignInLocale
  copy?: Partial<PodSignInCopy>
  developerMode?: boolean
  /** Icon on the A3 primary button. Defaults to the Xpod mark; pass `null` for none. */
  primaryIcon?: ReactNode
  capabilities?: { customService?: boolean; register?: boolean }
  /** A1 enter / A2 sign in again / A3 sign in with Xpod / the action a notice relabelled. */
  onPrimary(): void
  /** A1/A2 "use another account". */
  onUseAnother?(): void
  /** Optional "forget" action on A1/A2 remembered screens. */
  onForgetRemembered?(): void
  onCustomService?(input: string): void
  onRegister?(): void
  onToggleCustom?(open: boolean): void
  /**
   * Optional Pod provider dropdown mode: renders a floating listbox selector
   * with inline external-provider addition (auto-remembered by the host) and
   * zero layout shift inside the fixed sign-in frame.
   */
  providers?: readonly PodProviderOption[]
  selectedProviderUrl?: string
  appIsHttps?: boolean
  onSelectProvider?(url: string): void
  onAddProvider?(url: string): Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string }
  onRemoveProvider?(url: string): void
}

const RESTORE_REVEAL_DELAY_MS = 300

function NoticeLine({
  notice,
  developerMode,
  copy,
}: {
  notice: PodSignInNotice
  developerMode: boolean
  copy: PodSignInCopy
}) {
  const [copied, setCopied] = useState(false)
  const line = (
    <span className="inline-flex items-start gap-1.5">
      {notice.tone === 'warning' ? <TriangleAlert aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" /> : null}
      <span>{notice.text}</span>
    </span>
  )
  const tone = notice.tone === 'warning' ? 'text-warning' : 'text-muted-foreground'
  const role = notice.tone === 'warning' ? 'alert' : 'status'
  const detail = developerMode ? notice.developerDetail : undefined

  return (
    <div role={role} data-pod-sign-in="notice" data-tone={notice.tone} className={cn('text-[13px] leading-5', tone)}>
      {detail ? (
        <details>
          <summary
            title={copy.noticeDetailsToggle}
            className="cursor-pointer rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            {line}
          </summary>
          <div className="mt-1 rounded-lg bg-muted p-2 text-foreground">
            <pre className="whitespace-pre-wrap break-all font-mono text-xs">{detail}</pre>
            <button
              type="button"
              className="mt-1 h-9 rounded-lg px-2 text-[13px] font-medium text-primary hover:bg-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
              onClick={() => {
                void navigator.clipboard?.writeText(detail).then(() => setCopied(true), () => undefined)
              }}
            >
              {copied ? copy.noticeCopied : copy.noticeCopy}
            </button>
          </div>
        </details>
      ) : line}
    </div>
  )
}

function CustomServiceForm({
  copy,
  error,
  busy,
  onSubmit,
}: {
  copy: PodSignInCopy
  error?: string
  busy: boolean
  onSubmit?: (input: string) => void
}) {
  const [value, setValue] = useState('')
  const submit = (event: FormEvent) => {
    event.preventDefault()
    const input = value.trim()
    if (input && onSubmit) onSubmit(input)
  }
  return (
    <form onSubmit={submit} className="flex flex-col gap-3" data-pod-sign-in="custom-service">
      <Field label={copy.customLabel} error={error}>
        {(fieldProps) => (
          <Input
            {...fieldProps}
            name="service"
            type="text"
            inputMode="url"
            autoComplete="url"
            autoCapitalize="none"
            spellCheck={false}
            placeholder={copy.customPlaceholder}
            value={value}
            disabled={busy}
            className="h-11 rounded-lg bg-card text-sm"
            onChange={(event) => setValue(event.target.value)}
          />
        )}
      </Field>
      <ActionButton type="submit" variant="outline" className={outlineButtonClass} busy={busy} disabled={!value.trim()}>
        {copy.customSubmit}
      </ActionButton>
    </form>
  )
}

function PodProviderDropdown({
  providers,
  selectedProviderUrl,
  appIsHttps,
  busy,
  copy,
  onSelectProvider,
  onAddProvider,
  onRemoveProvider,
}: {
  providers: readonly PodProviderOption[]
  selectedProviderUrl?: string
  appIsHttps: boolean
  busy: boolean
  copy: PodSignInCopy
  onSelectProvider?(url: string): void
  onAddProvider?(url: string): Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string }
  onRemoveProvider?(url: string): void
}) {
  const [open, setOpen] = useState(false)
  const [inputUrl, setInputUrl] = useState('')
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const labelId = useId()
  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([])

  const selected = providers.find((item) => item.url === selectedProviderUrl) ?? providers[0]

  useEffect(() => {
    if (!open) return undefined
    const handlePointerDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setOpen(false)
        triggerRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [open])

  const moveFocus = (event: ReactKeyboardEvent) => {
    if (!open || providers.length === 0) return
    const target = event.target as HTMLElement | null
    if (target?.tagName === 'INPUT') return
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const currentIndex = optionRefs.current.findIndex((el) => el === document.activeElement)
    let nextIndex = 0
    if (event.key === 'ArrowDown') {
      nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % providers.length
    } else if (event.key === 'ArrowUp') {
      nextIndex = currentIndex < 0 ? providers.length - 1 : (currentIndex - 1 + providers.length) % providers.length
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = providers.length - 1
    }
    optionRefs.current[nextIndex]?.focus()
  }

  const handleAdd = async (event: FormEvent) => {
    event.preventDefault()
    const checked = validateIssuerUrl(inputUrl, appIsHttps)
    if (!checked.ok) {
      setError(checked.error)
      return
    }
    setError(undefined)
    if (!onAddProvider) {
      onSelectProvider?.(checked.url)
      setInputUrl('')
      setOpen(false)
      triggerRef.current?.focus()
      return
    }
    setAdding(true)
    try {
      const result = await onAddProvider(checked.url)
      if (!result.ok) {
        setError(result.error ?? copy.noticeUnreachable)
        return
      }
      setInputUrl('')
      setOpen(false)
      triggerRef.current?.focus()
    } finally {
      setAdding(false)
    }
  }

  return (
    <div ref={wrapRef} className="relative flex flex-col gap-1.5" data-pod-sign-in="provider-dropdown" onKeyDown={moveFocus}>
      <span id={labelId} className="text-[13px] font-medium text-muted-foreground">{copy.podProviderLabel}</span>
      <button
        ref={triggerRef}
        type="button"
        disabled={busy}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-labelledby={labelId}
        className="flex min-h-11 w-full items-center justify-between gap-2 rounded-lg border border-input bg-card px-3 text-left text-sm text-foreground hover:bg-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-60"
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="truncate font-medium">{selected?.label ?? ''}</span>
        <ChevronDown aria-hidden="true" className={cn('h-4 w-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-180')} />
      </button>

      {open ? (
        <div className="absolute left-0 right-0 top-[calc(100%+6px)] z-30 flex flex-col gap-1.5 rounded-xl border border-border bg-card p-1.5 shadow-lg">
          <div role="listbox" aria-labelledby={labelId} className="flex max-h-40 flex-col gap-0.5 overflow-y-auto">
            {providers.map((item, idx) => {
              const isSelected = item.url === selected?.url
              return (
                <div
                  key={item.url}
                  className={cn(
                    'flex items-center justify-between gap-1 rounded-lg',
                    isSelected ? 'bg-accent' : 'hover:bg-muted',
                  )}
                >
                  <button
                    ref={(el) => { optionRefs.current[idx] = el }}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className="flex min-h-11 min-w-0 flex-1 items-center justify-between gap-2 rounded-lg px-2.5 text-left text-sm text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
                    onClick={() => {
                      onSelectProvider?.(item.url)
                      setOpen(false)
                      triggerRef.current?.focus()
                    }}
                  >
                    <span className="truncate font-medium">{item.label}</span>
                    {isSelected ? <Check aria-hidden="true" className="h-4 w-4 shrink-0 text-primary" /> : null}
                  </button>
                  {!item.builtin && onRemoveProvider ? (
                    <button
                      type="button"
                      aria-label={formatCopy(copy.podProviderRemove, { provider: item.label })}
                      className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:text-destructive focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
                      onClick={() => onRemoveProvider(item.url)}
                    >
                      <X aria-hidden="true" className="h-4 w-4" />
                    </button>
                  ) : null}
                </div>
              )
            })}
          </div>

          {onAddProvider ? (
            <form onSubmit={(event) => void handleAdd(event)} className="flex flex-col gap-1.5 border-t border-border pt-1.5" noValidate>
              <div className="flex items-center gap-1.5">
                <Input
                  type="url"
                  inputMode="url"
                  autoCapitalize="none"
                  spellCheck={false}
                  aria-label={copy.podProviderAddPlaceholder}
                  placeholder={copy.podProviderAddPlaceholder}
                  value={inputUrl}
                  disabled={adding}
                  className="min-h-11 flex-1 rounded-lg bg-background px-2.5 text-sm"
                  onChange={(event) => {
                    setInputUrl(event.target.value)
                    if (error) setError(undefined)
                  }}
                />
                <ActionButton
                  type="submit"
                  className="min-h-11 shrink-0 rounded-lg px-3 text-sm font-medium"
                  busy={adding}
                  disabled={!inputUrl.trim()}
                >
                  {copy.podProviderAdd}
                </ActionButton>
              </div>
              {error ? <p role="alert" className="px-1 text-xs leading-5 text-destructive">{error}</p> : null}
            </form>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/**
 * Application-side sign-in body (A and C groups). One column: source mark,
 * one h1, main content, actions. It renders no request, redirect or storage
 * access; the host's controller maps its state to `state` and `notice`.
 */
export function PodSignIn({
  app,
  brand,
  state,
  notice,
  locale = 'zh-CN',
  copy: copyOverrides,
  developerMode = false,
  primaryIcon,
  capabilities,
  onPrimary,
  onUseAnother,
  onForgetRemembered,
  onCustomService,
  onRegister,
  onToggleCustom,
  providers,
  selectedProviderUrl,
  appIsHttps,
  onSelectProvider,
  onAddProvider,
  onRemoveProvider,
}: PodSignInProps) {
  const copy = resolvePodSignInCopy(locale, copyOverrides)
  const pastRestoreDelay = usePastDelay(RESTORE_REVEAL_DELAY_MS)
  const [localCustomOpen, setLocalCustomOpen] = useState(false)
  const source = brand ? <div data-pod-sign-in="source">{brand}</div> : <SourceMark icon={app.icon} name={app.name} />

  if (state.kind === 'restoring') {
    const identity = pastRestoreDelay ? state.identity : undefined
    return (
      <ScreenLayout data-pod-sign-in-state="restoring">
        {source}
        <div className="flex flex-1 flex-col items-center justify-center gap-3 text-center">
          {identity ? (
            <>
              <PodAvatar name={identity.displayName} avatarUrl={identity.avatarUrl} storage={identity.storage} />
              <h1 className="text-[17px] font-semibold text-foreground">{identity.displayName}</h1>
            </>
          ) : (
            <h1 className="sr-only">{app.name}</h1>
          )}
          <div role="status" aria-live="polite">
            {pastRestoreDelay ? (
              <p className="flex items-center gap-2 text-[13px] text-muted-foreground">
                <Spinner />
                {copy.restoring}
              </p>
            ) : null}
          </div>
        </div>
      </ScreenLayout>
    )
  }

  const busy = state.busy === true
  const primaryLabel = notice?.primaryLabel
    ?? (state.kind === 'remembered'
      ? formatCopy(copy.enterApp, { app: app.name })
      : state.kind === 'expired'
        ? copy.reauthenticate
        : copy.useXpod)
  const noticeNode = notice ? <NoticeLine notice={notice} developerMode={developerMode} copy={copy} /> : null

  if (state.kind === 'remembered' || state.kind === 'expired') {
    return (
      <ScreenLayout
        data-pod-sign-in-state={state.kind}
        actions={(
          <>
            {noticeNode}
            <ActionButton className={primaryButtonClass} busy={busy} data-pod-sign-in-primary="true" onClick={onPrimary}>
              {primaryLabel}
            </ActionButton>
            {onUseAnother || onForgetRemembered ? (
              <div className="flex items-center justify-center gap-2">
                {onUseAnother ? (
                  <ActionButton variant="ghost" className={cn(textButtonClass, onForgetRemembered ? 'px-3' : 'w-full')} disabled={busy} onClick={onUseAnother}>
                    {copy.useAnother}
                  </ActionButton>
                ) : null}
                {onForgetRemembered ? (
                  <ActionButton variant="ghost" className={cn(textButtonClass, 'px-3 text-muted-foreground hover:text-destructive')} disabled={busy} onClick={onForgetRemembered}>
                    {copy.forgetAccount}
                  </ActionButton>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      >
        {source}
        <div className="flex flex-1 flex-col items-center justify-center gap-3 text-center">
          <PodAvatar name={state.identity.displayName} avatarUrl={state.identity.avatarUrl} storage={state.identity.storage} />
          <h1 className="text-[17px] font-semibold text-foreground">{state.identity.displayName}</h1>
          {state.kind === 'expired' ? <p className="text-sm text-muted-foreground">{copy.expiredLine}</p> : null}
        </div>
      </ScreenLayout>
    )
  }

  // choose-service (A3)
  const useProviderDropdown = Array.isArray(providers) && providers.length > 0
  if (useProviderDropdown) {
    const resolvedAppIsHttps = appIsHttps ?? (typeof window !== 'undefined' ? window.location.protocol === 'https:' : true)
    const dropdownPrimaryLabel = notice?.primaryLabel ?? copy.customSubmit
    return (
      <ScreenLayout
        data-pod-sign-in-state="choose-service"
        actions={(
          <>
            {noticeNode}
            <ActionButton className={primaryButtonClass} busy={busy} data-pod-sign-in-primary="true" onClick={onPrimary}>
              {dropdownPrimaryLabel}
            </ActionButton>
          </>
        )}
      >
        <div className="flex flex-1 flex-col justify-center gap-6">
          <div className="flex flex-col items-center gap-2 text-center">
            {app.icon ? (
              <span aria-hidden="true" className="flex h-12 w-12 items-center justify-center overflow-hidden rounded-xl">{app.icon}</span>
            ) : null}
            <h1 className="text-[17px] font-semibold text-foreground">{formatCopy(copy.signInTitle, { service: app.name })}</h1>
          </div>
          <PodProviderDropdown
            providers={providers}
            selectedProviderUrl={selectedProviderUrl}
            appIsHttps={resolvedAppIsHttps}
            busy={busy}
            copy={copy}
            onSelectProvider={onSelectProvider}
            onAddProvider={onAddProvider}
            onRemoveProvider={onRemoveProvider}
          />
        </div>
      </ScreenLayout>
    )
  }

  const allowCustom = capabilities?.customService !== false
  const allowRegister = capabilities?.register !== false && Boolean(onRegister)
  const customOpen = allowCustom && (state.customOpen ?? localCustomOpen)
  const toggleCustom = () => {
    const next = !customOpen
    setLocalCustomOpen(next)
    onToggleCustom?.(next)
  }

  return (
    <ScreenLayout
      data-pod-sign-in-state="choose-service"
      actions={(
        <>
        {noticeNode}
        <ActionButton className={primaryButtonClass} busy={busy} data-pod-sign-in-primary="true" onClick={onPrimary}>
          {!notice?.primaryLabel && primaryIcon !== null ? <span aria-hidden="true" className="mr-2 flex">{primaryIcon ?? <XpodMark size={20} />}</span> : null}
          {primaryLabel}
        </ActionButton>
        {allowCustom ? (
          <>
            <ActionButton
              variant="outline"
              className={outlineButtonClass}
              disabled={busy}
              aria-expanded={customOpen}
              onClick={toggleCustom}
            >
              {copy.useOtherSolid}
            </ActionButton>
            {customOpen ? (
              <CustomServiceForm copy={copy} error={state.customError} busy={busy} onSubmit={onCustomService} />
            ) : null}
          </>
        ) : null}
        {allowRegister ? (
          <p className="text-center text-[13px] text-muted-foreground">
            {copy.noAccount}
            <button
              type="button"
              className="ml-1 h-9 rounded px-1 font-medium text-primary hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
              disabled={busy}
              onClick={onRegister}
            >
              {copy.register}
            </button>
          </p>
        ) : null}
        </>
      )}
    >
      {source}
      <div className="flex flex-col gap-2">
        <h1 className="text-[17px] font-semibold text-foreground">{copy.chooseTitle}</h1>
        <p className="text-sm leading-[22px] text-muted-foreground">{copy.chooseLead}</p>
        <div className="flex flex-col">
          <Disclosure summary={copy.whatIsWebId}>{copy.whatIsWebIdBody}</Disclosure>
          <Disclosure summary={copy.whatIsPod}>{copy.whatIsPodBody}</Disclosure>
        </div>
      </div>
    </ScreenLayout>
  )
}
