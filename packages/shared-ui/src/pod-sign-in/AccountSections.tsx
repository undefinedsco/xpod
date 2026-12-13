import { useId, useState, type FormEvent, type ReactNode } from 'react'
import { ChevronRight, KeyRound, Server, UserRound } from 'lucide-react'
import {
  DeviceIdentity,
  listRowClass,
  sectionClass,
  SectionHeader,
  type DeviceSummary,
} from './account-parts'
import { formatCopy, resolvePodSignInCopy, type PodSignInCopy, type PodSignInLocale } from './copy'
import { DevicePickerDialog } from './DeviceDialogs'
import { NetworkPanel, type NetworkPanelProps } from './NetworkPanel'
import {
  ActionButton,
  Field,
  Hostname,
  PodAvatar,
  Spinner,
  outlineButtonClass,
  primaryButtonClass,
  textButtonClass,
} from './parts'
import { Input } from '../input'
import type { AppIdentity, StorageLocation } from './types'
import { cn } from '../utils'

interface LocalizedProps {
  locale?: PodSignInLocale
  copy?: Partial<PodSignInCopy>
}

const smallButtonClass = 'h-9 rounded-lg px-3 text-sm font-medium'

/** Full addresses stay available, with identity and storage named separately. */
function BindingAddresses({ webId, podUrl, copy }: { webId?: string; podUrl?: string; copy: PodSignInCopy }) {
  return (
    <details className="mt-1 min-w-0 text-xs">
      <summary className="w-fit cursor-pointer rounded py-1 text-primary underline-offset-4 hover:underline">{copy.showAddresses}</summary>
      <dl className="mt-1 grid min-w-0 gap-2">
        {[{ label: copy.identityAddress, url: webId }, { label: copy.storageAddress, url: podUrl }]
          .filter((address) => address.url)
          .map(({ label, url }) => (
            <div key={label} className="min-w-0">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="min-w-0">
                <a className="break-all text-primary underline underline-offset-4" href={url} target="_blank" rel="noopener noreferrer">
                  <Hostname className="text-inherit">{url}</Hostname>
                </a>
              </dd>
            </div>
          ))}
      </dl>
    </details>
  )
}

// ---------------------------------------------------------------------------
// WebID section
// ---------------------------------------------------------------------------

export interface WebIdEntry {
  id: string
  displayName: string
  /** WebID URL; shown in monospace. */
  webId: string
  avatarUrl?: string
  /** Omitted when the host cannot classify the storage location; never guessed. */
  storage?: StorageLocation
  /** The Pod URL this WebID's data lives in; omitted when the host does not know it. */
  podUrl?: string
  /** The device holding this WebID's Pod. */
  deviceId?: string
  deviceName?: string
  authorizedAppCount?: number
  /** True when the host can delete this WebID's Pod; only then is the action offered. */
  removable?: boolean
  /** Explicit capability to authorize deletion; not deletion itself. */
  authorizable?: boolean
}

/** A Pod the host knows about but cannot associate with any WebID. */
export interface UnlinkedPodEntry {
  id: string
  /** Storage URL of the Pod; shown in monospace. Never a WebID. */
  storageUrl: string
  displayName: string
  /** Omitted when the host cannot classify the storage location; never guessed. */
  storage?: StorageLocation
  /** True when the host can delete this Pod; only then is the action offered. */
  removable?: boolean
  /** Explicit capability to authorize deletion; not deletion itself. */
  authorizable?: boolean
}

export interface CreateWebIdFormProps extends LocalizedProps {
  name: string
  onNameChange(name: string): void
  /** Preview of the WebID address for the typed name. */
  addressPreview?: string
  nameHint?: { tone: 'ok' | 'error'; text: string }
  devices: DeviceSummary[]
  selectedDeviceId: string
  onSelectDevice(deviceId: string): void
  /** Opens the shared "add device" dialog (owned by the host). */
  onAddDevice(): void
  /** True while the Pod is being created. */
  creating?: boolean
  /** True while Xpod on the selected device is being started. */
  starting?: boolean
  /** Required for a device whose Xpod is stopped: it is started before anything is created. */
  onStartDevice?(deviceId: string): void
  onSubmit(): void
  onCancel?(): void
}

/**
 * Two steps, like choosing a delivery address: a name, then a location shown
 * as a summary card with "Change ›". Choosing happens in a picker dialog and
 * involves no network settings.
 */
export function CreateWebIdForm({
  name,
  onNameChange,
  addressPreview,
  nameHint,
  devices,
  selectedDeviceId,
  onSelectDevice,
  onAddDevice,
  creating = false,
  starting = false,
  onStartDevice,
  onSubmit,
  onCancel,
  locale,
  copy: overrides,
}: CreateWebIdFormProps) {
  const copy = resolvePodSignInCopy(locale, overrides)
  const [pickerOpen, setPickerOpen] = useState(false)
  const selected = devices.find((device) => device.id === selectedDeviceId)
  const needsStart = selected?.status === 'stopped'
  const busy = creating || starting
  const trimmed = name.trim()

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (busy || !selected) return
    if (needsStart) onStartDevice?.(selected.id)
    else if (trimmed && nameHint?.tone !== 'error') onSubmit()
  }

  return (
    <form
      onSubmit={submit}
      aria-label={copy.createWebId}
      data-pod-sign-in="create-webid"
      className="flex flex-col gap-4 border-t border-border bg-muted p-4"
      noValidate
    >
      <Field
        label={`1 · ${copy.createStepName}`}
        error={nameHint?.tone === 'error' ? nameHint.text : undefined}
        hint={nameHint?.tone === 'ok'
          ? <span role="status">{nameHint.text}</span>
          : addressPreview ? <span><span className="sr-only">{copy.createNameHint}: </span><Hostname>{addressPreview}</Hostname></span> : undefined}
      >
        {(fieldProps) => (
          <Input
            {...fieldProps}
            name="webIdName"
            type="text"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={name}
            disabled={busy}
            onChange={(event) => onNameChange(event.target.value)}
          />
        )}
      </Field>

      <div className="flex flex-col gap-1.5">
        <p className="text-[13px] font-medium text-foreground">{`2 · ${copy.createStepLocation}`}</p>
        {selected ? (
          <div className={listRowClass} data-pod-sign-in="selected-device">
            <DeviceIdentity device={selected} copy={copy} />
            <button
              type="button"
              className={cn(textButtonClass, 'shrink-0 text-primary hover:underline')}
              disabled={busy}
              onClick={() => setPickerOpen(true)}
            >
              {copy.changeDevice}
            </button>
          </div>
        ) : null}
        <p className="text-[13px] text-muted-foreground">{copy.cannotChangeLater}</p>
      </div>

      {creating ? (
        <p role="status" aria-live="polite" className="flex items-center gap-2 text-[13px] text-muted-foreground">
          <Spinner />
          {copy.creatingNote}
        </p>
      ) : null}

      <div className="flex flex-col gap-2">
        <ActionButton
          type="submit"
          className={primaryButtonClass}
          busy={busy}
          disabled={!selected || (needsStart ? !onStartDevice : !trimmed || nameHint?.tone === 'error')}
        >
          {needsStart ? copy.startDeviceXpod : copy.createPod}
        </ActionButton>
        {onCancel ? (
          <ActionButton variant="outline" className={outlineButtonClass} disabled={busy} onClick={onCancel}>{copy.cancel}</ActionButton>
        ) : null}
      </div>

      <DevicePickerDialog
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        devices={devices}
        selectedDeviceId={selectedDeviceId}
        onSelect={onSelectDevice}
        onAddDevice={() => {
          setPickerOpen(false)
          onAddDevice()
        }}
        locale={locale}
        copy={overrides}
      />
    </form>
  )
}

export interface WebIdSectionProps extends LocalizedProps {
  webIds: WebIdEntry[]
  /**
   * Pods that exist but cannot be linked to any WebID. Shown as their own
   * storage rows so real Pods never disappear just because the account has no
   * matching identity binding. No WebID relationship is implied.
   */
  unlinkedPods?: UnlinkedPodEntry[]
  /**
   * Inline create form. Omitted by hosts that create WebIDs elsewhere (e.g. the
   * read-only Account overview); `onCreateExternal` then provides the entry.
   */
  createForm?: CreateWebIdFormProps
  /** Open when arriving from authorization with no WebID; collapsed on a plain visit. */
  createOpen?: boolean
  onCreateOpenChange?(open: boolean): void
  /** Shown instead of the inline form when the host creates WebIDs elsewhere. */
  onCreateExternal?(): void
  /** Overrides the external-create button label; defaults to `createWebId`. */
  createExternalLabel?: string
  onLinkExisting?(): void
  /** Jump to the device that holds a WebID's Pod. */
  onGoToDevice?(deviceId: string): void
  /** Offered only for entries flagged `removable`. */
  onRemoveStorage?(entry: WebIdEntry): void
  /** Overrides the remove action label; defaults to `revokeCredential` ("删除"). */
  removeStorageLabel?: string
  authorizeStorageLabel?: string
  onAuthorizeStorage?(entry: WebIdEntry): void
  onAuthorizeUnlinkedPod?(entry: UnlinkedPodEntry): void
  /** Offered only for unlinked Pods flagged `removable`. */
  onRemoveUnlinkedPod?(entry: UnlinkedPodEntry): void
}

/** The identities of the account, one row per WebID with its Pod, plus the create form. */
export function WebIdSection({
  webIds,
  createOpen = false,
  onCreateOpenChange,
  createForm,
  onCreateExternal,
  createExternalLabel,
  onLinkExisting,
  onGoToDevice,
  onRemoveStorage,
  removeStorageLabel,
  authorizeStorageLabel,
  onAuthorizeStorage,
  onAuthorizeUnlinkedPod,
  unlinkedPods,
  onRemoveUnlinkedPod,
  locale,
  copy: overrides,
}: WebIdSectionProps) {
  const copy = resolvePodSignInCopy(locale, overrides)
  const titleId = useId()
  return (
    <section aria-labelledby={titleId} data-pod-sign-in="webid-section" className={sectionClass}>
      <SectionHeader
        id={titleId}
        icon={UserRound}
        title={copy.webIdSectionTitle}
        hint={copy.webIdSectionHint}
        actions={(
        <div className="flex shrink-0 items-center gap-2">
          {onLinkExisting ? (
            <ActionButton variant="ghost" className={smallButtonClass} onClick={onLinkExisting}>{copy.linkExistingWebId}</ActionButton>
          ) : null}
          {createForm && !createOpen ? (
            <ActionButton variant="outline" className={smallButtonClass} onClick={() => onCreateOpenChange?.(true)}>{copy.createWebId}</ActionButton>
          ) : null}
          {!createForm && onCreateExternal ? (
            <ActionButton variant="outline" className={smallButtonClass} onClick={onCreateExternal}>{createExternalLabel ?? copy.createWebId}</ActionButton>
          ) : null}
        </div>
        )}
      />

      {webIds.length === 0 ? (
        <p className="rounded-lg border border-border bg-card px-3 py-3 text-sm text-muted-foreground">{copy.webIdEmpty}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {webIds.map((entry) => (
            <li key={entry.id} className={listRowClass} data-webid-id={entry.id}>
              <PodAvatar name={entry.displayName} avatarUrl={entry.avatarUrl} storage={entry.storage} size={40} />
              <div className="flex min-w-0 flex-1 flex-col">
                <a className="truncate text-sm font-medium text-primary hover:underline" href={entry.webId} target="_blank" rel="noopener noreferrer">
                  {entry.displayName}
                </a>
                {entry.storage ? <span className="text-xs text-muted-foreground">{entry.storage.label}</span> : null}
                <BindingAddresses webId={entry.webId} podUrl={entry.podUrl} copy={copy} />
                <span className="flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
                  {entry.deviceName ? (
                    entry.deviceId && onGoToDevice ? (
                      <button
                        type="button"
                        className="rounded text-xs text-primary hover:underline"
                        onClick={() => onGoToDevice(entry.deviceId!)}
                      >
                        {formatCopy(copy.podOnDevice, { device: entry.deviceName })}
                      </button>
                    ) : <span>{formatCopy(copy.podOnDevice, { device: entry.deviceName })}</span>
                  ) : null}
                  {entry.authorizedAppCount !== undefined ? (
                    <span>{formatCopy(copy.authorizedApps, { count: entry.authorizedAppCount })}</span>
                  ) : null}
                </span>
              </div>
              {!entry.removable && entry.authorizable && onAuthorizeStorage && authorizeStorageLabel ? (
                <ActionButton variant="outline" className={cn(smallButtonClass, 'shrink-0')}
                  aria-label={`${authorizeStorageLabel} ${entry.displayName}`}
                  onClick={() => onAuthorizeStorage(entry)}>{authorizeStorageLabel}</ActionButton>
              ) : null}
              {entry.removable && onRemoveStorage ? (
                <ActionButton
                  variant="outline"
                  aria-label={`${removeStorageLabel ?? copy.revokeCredential} ${entry.displayName}`}
                  className={cn(smallButtonClass, 'shrink-0 border-destructive/50 text-destructive hover:text-destructive')}
                  onClick={() => onRemoveStorage(entry)}
                >
                  {removeStorageLabel ?? copy.revokeCredential}
                </ActionButton>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {unlinkedPods && unlinkedPods.length > 0 ? (
        <ul className="flex flex-col gap-2" data-pod-sign-in="unlinked-pods">
          {unlinkedPods.map((pod) => (
            <li key={pod.id} className={listRowClass} data-unlinked-pod-id={pod.id}>
              <PodAvatar name={pod.displayName} storage={pod.storage} size={40} />
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-sm font-medium text-foreground">{pod.displayName}</span>
                {pod.storage ? <span className="text-xs text-muted-foreground">{pod.storage.label}</span> : null}
                <BindingAddresses podUrl={pod.storageUrl} copy={copy} />
              </div>
              {!pod.removable && pod.authorizable && onAuthorizeUnlinkedPod && authorizeStorageLabel ? (
                <ActionButton variant="outline" className={cn(smallButtonClass, 'shrink-0')}
                  aria-label={`${authorizeStorageLabel} ${pod.displayName}`}
                  onClick={() => onAuthorizeUnlinkedPod(pod)}>{authorizeStorageLabel}</ActionButton>
              ) : null}
              {pod.removable && onRemoveUnlinkedPod ? (
                <ActionButton
                  variant="outline"
                  aria-label={`${removeStorageLabel ?? copy.revokeCredential} ${pod.displayName}`}
                  className={cn(smallButtonClass, 'shrink-0 border-destructive/50 text-destructive hover:text-destructive')}
                  onClick={() => onRemoveUnlinkedPod(pod)}
                >
                  {removeStorageLabel ?? copy.revokeCredential}
                </ActionButton>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      {createForm && createOpen ? (
        <CreateWebIdForm
          {...createForm}
          locale={createForm.locale ?? locale}
          copy={createForm.copy ?? overrides}
          onCancel={createForm.onCancel ?? (webIds.length > 0 ? () => onCreateOpenChange?.(false) : undefined)}
        />
      ) : null}
    </section>
  )
}

// ---------------------------------------------------------------------------
// Device section
// ---------------------------------------------------------------------------

export interface DeviceSectionProps extends LocalizedProps {
  devices: DeviceSummary[]
  onAddDevice(): void
  /** The device whose network panel is expanded, if any. */
  networkDeviceId?: string
  onToggleNetwork(deviceId: string): void
  /** Props of the panel shown under `networkDeviceId`. */
  network?: Omit<NetworkPanelProps, 'locale' | 'copy'>
  /** Only offered for online devices whose Xpod is stopped, and only when the host can start it. */
  onStartDevice?(deviceId: string): void
  startingDeviceId?: string
}

/** Xpod Cloud and every edge device signed in to this account. Network belongs to the device. */
export function DeviceSection({
  devices,
  onAddDevice,
  networkDeviceId,
  onToggleNetwork,
  network,
  onStartDevice,
  startingDeviceId,
  locale,
  copy: overrides,
}: DeviceSectionProps) {
  const copy = resolvePodSignInCopy(locale, overrides)
  const titleId = useId()
  return (
    <section aria-labelledby={titleId} data-pod-sign-in="device-section" className={sectionClass}>
      <SectionHeader
        id={titleId}
        icon={Server}
        title={copy.deviceSectionTitle}
        hint={copy.deviceSectionHint}
        actions={<ActionButton variant="outline" className={cn(smallButtonClass, 'shrink-0')} onClick={onAddDevice}>{copy.addDevice}</ActionButton>}
      />
      <ul className="flex flex-col gap-2">
        {devices.map((device) => {
          const expanded = device.id === networkDeviceId
          const panelId = `${titleId}-network-${device.id}`
          return (
            <li key={device.id} className="flex flex-col gap-2" data-device-row={device.id}>
              <div className={listRowClass}>
                <DeviceIdentity device={device} copy={copy} />
                {device.kind === 'edge' ? (
                  <button
                    type="button"
                    aria-expanded={expanded}
                    aria-controls={expanded ? panelId : undefined}
                    className={cn(textButtonClass, 'shrink-0 text-primary hover:underline')}
                    onClick={() => onToggleNetwork(device.id)}
                  >
                    {expanded ? copy.collapseAction : device.status === 'unreachable' ? copy.fixAction : copy.networkAction}
                    <ChevronRight aria-hidden="true" className={cn('ml-0.5 inline h-3.5 w-3.5 transition-transform', expanded && 'rotate-90')} />
                  </button>
                ) : null}
                {device.status === 'stopped' && onStartDevice ? (
                  <ActionButton
                    variant="outline"
                    className={cn(smallButtonClass, 'shrink-0')}
                    busy={startingDeviceId === device.id}
                    onClick={() => onStartDevice(device.id)}
                  >
                    {copy.startAction}
                  </ActionButton>
                ) : null}
              </div>
              {expanded && network ? (
                <div id={panelId}>
                  <NetworkPanel {...network} locale={locale} copy={overrides} />
                </div>
              ) : null}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

export interface CredentialEntry {
  id: string
  label: string
  /** The WebID this credential acts as. */
  webIdName: string
  createdLabel?: string
}

export interface CredentialSectionProps extends LocalizedProps {
  credentials: CredentialEntry[]
  /** False when the account has no WebID yet. */
  canCreate: boolean
  onCreate(): void
  onRevoke?(credentialId: string): void
}

/** Solid client credentials: let a script or service reach a Pod as one WebID. */
export function CredentialSection({ credentials, canCreate, onCreate, onRevoke, locale, copy: overrides }: CredentialSectionProps) {
  const copy = resolvePodSignInCopy(locale, overrides)
  const titleId = useId()
  return (
    <section aria-labelledby={titleId} data-pod-sign-in="credential-section" className={sectionClass}>
      <SectionHeader
        id={titleId}
        icon={KeyRound}
        title={copy.credentialSectionTitle}
        hint={copy.credentialSectionHint}
        actions={<ActionButton variant="outline" className={cn(smallButtonClass, 'shrink-0')} disabled={!canCreate} onClick={onCreate}>{copy.createCredential}</ActionButton>}
      />
      {credentials.length === 0 ? (
        <p className="rounded-lg border border-border bg-card px-3 py-3 text-sm text-muted-foreground">{copy.credentialEmpty}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {credentials.map((credential) => (
            <li key={credential.id} className={listRowClass}>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-sm font-medium text-foreground">{credential.label}</span>
                <span className="truncate text-xs text-muted-foreground">
                  {credential.webIdName}{credential.createdLabel ? ` · ${credential.createdLabel}` : ''}
                </span>
              </span>
              {onRevoke ? (
                <button
                  type="button"
                  aria-label={`${copy.revokeCredential} ${credential.label}`}
                  className={cn(textButtonClass, 'shrink-0 text-destructive hover:underline')}
                  onClick={() => onRevoke(credential.id)}
                >
                  {copy.revokeCredential}
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

// ---------------------------------------------------------------------------
// Consent resume banner
// ---------------------------------------------------------------------------

export interface ConsentResumeBannerProps extends LocalizedProps {
  app: AppIdentity
  /** False until a Pod exists: the continue button stays disabled. */
  podReady: boolean
  /** True when the pending OIDC interaction timed out while managing account/devices. */
  expired?: boolean
  onContinue(): void
  /** Called when `expired` is true to return to the requesting app and start fresh. */
  onRestart?(): void
  onCancel(): void
  /** Replaces the default status sentence. */
  statusText?: ReactNode
  pending?: boolean
}

/** Top-of-page bar that leads back to authorization after managing the account. */
export function ConsentResumeBanner({
  app,
  podReady,
  expired = false,
  onContinue,
  onRestart,
  onCancel,
  statusText,
  pending = false,
  locale,
  copy: overrides,
}: ConsentResumeBannerProps) {
  const copy = resolvePodSignInCopy(locale, overrides)
  const titleId = useId()
  const resolvedTitle = expired
    ? formatCopy(copy.resumeExpiredTitle, { app: app.name })
    : formatCopy(copy.resumeTitle, { app: app.name })
  const resolvedStatus = statusText ?? (
    expired
      ? formatCopy(podReady ? copy.resumeExpiredReady : copy.resumeExpiredNotReady, { app: app.name })
      : (podReady ? copy.resumeReady : copy.resumeWaiting)
  )
  return (
    <section
      aria-labelledby={titleId}
      data-pod-sign-in="consent-resume"
      data-expired={expired ? 'true' : undefined}
      className={cn(
        'pod-sign-in flex flex-wrap items-center gap-3 rounded-lg px-4 py-3 text-foreground',
        expired ? 'border border-destructive/40 bg-destructive/5' : 'bg-muted',
      )}
    >
      {app.icon ? (
        <span aria-hidden="true" className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-lg">{app.icon}</span>
      ) : null}
      <div className="flex min-w-0 flex-1 flex-col">
        <p id={titleId} className={cn('text-sm font-semibold', expired && 'text-destructive')}>{resolvedTitle}</p>
        <p role="status" aria-live="polite" className="text-[13px] text-muted-foreground">
          {resolvedStatus}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <button type="button" className={cn(textButtonClass, 'text-primary hover:underline')} disabled={pending} onClick={onCancel}>
          {copy.resumeCancel}
        </button>
        {expired ? (
          <ActionButton className="h-11 rounded-lg px-4 text-sm font-medium" busy={pending} onClick={onRestart ?? onCancel}>
            {formatCopy(copy.resumeRestart, { app: app.name })}
          </ActionButton>
        ) : (
          <ActionButton className="h-11 rounded-lg px-4 text-sm font-medium" busy={pending} disabled={!podReady} onClick={onContinue}>
            {formatCopy(copy.resumeContinue, { app: app.name })}
          </ActionButton>
        )}
      </div>
    </section>
  )
}
