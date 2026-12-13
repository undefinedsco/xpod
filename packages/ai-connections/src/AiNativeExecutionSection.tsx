import { useEffect, useRef, useState } from 'react'
import {
  Button,
  InlineNotice,
  ListSurface,
  SectionHeader,
  executorOfficialGuide,
  formatExecutorAvailability,
  formatExecutorCapabilityCheck,
  formatExecutorReason,
} from '@undefineds.co/shared-ui'
import { ExternalLink, Loader2, RefreshCcw, Terminal } from 'lucide-react'
import type {
  AiNativeExecutionCapability,
  AiNativeExecutionDevice,
  AiNativeExecutionRead,
  TaskExecutorStatus,
} from '@undefineds.co/extension-sdk/web'

/**
 * The execution-device facts the AI Connections page shows.
 *
 * This is presentation only: the capability owns the scoped, authenticated read
 * and returns the already-safe executor projection; this section never probes a
 * CLI, changes login state, manages installation or writes anything. The rows
 * are therefore shown once, from one read, and an executor's vendor identity is
 * just its label - official install/update links come only from the static
 * presentation table, never from the response.
 */
type ExecutionSnapshot =
  | { status: 'checking' }
  | {
    status: 'ready'
    devices: readonly AiNativeExecutionDevice[]
    incomplete: boolean
  }
  | { status: 'unavailable' }
  | { status: 'failed' }

export function AiNativeExecutionSection({
  capability,
}: {
  capability: AiNativeExecutionCapability
}) {
  const [readback, setReadback] = useState<{
    capability: AiNativeExecutionCapability
    refreshKey: number
    snapshot: ExecutionSnapshot
  }>()
  const [refreshKey, setRefreshKey] = useState(0)
  const generation = useRef(0)
  const snapshot: ExecutionSnapshot = readback?.capability === capability && readback.refreshKey === refreshKey
    ? readback.snapshot
    : { status: 'checking' }

  useEffect(() => {
    const controller = new AbortController()
    const current = ++generation.current
    const setSnapshot = (next: ExecutionSnapshot) => setReadback({ capability, refreshKey, snapshot: next })
    let request: Promise<AiNativeExecutionRead>
    try {
      request = capability.list(controller.signal)
    } catch {
      // A capability that cannot even start a read is the same neutral
      // "unavailable" outcome, never a fabricated empty device.
      setSnapshot({ status: 'failed' })
      return () => {
        generation.current += 1
        controller.abort()
      }
    }
    void request
      .then((read) => {
        // A refresh started for another capability, a newer refresh, or an
        // unmounted page is out of scope: its answer is discarded, not merged.
        if (controller.signal.aborted || generation.current !== current) return
        if (read.state === 'unavailable') {
          setSnapshot({ status: 'unavailable' })
          return
        }
        setSnapshot({
          status: 'ready',
          devices: read.devices,
          incomplete: read.incomplete === true,
        })
      })
      .catch(() => {
        if (controller.signal.aborted || generation.current !== current) return
        setSnapshot({ status: 'failed' })
      })
    return () => {
      generation.current += 1
      controller.abort()
    }
  }, [capability, refreshKey])

  // A known-empty result is not a section: there is nothing to describe. An
  // `unavailable` answer stays visible because it genuinely differs from that
  // absence, and a partial read keeps its neutral note (plus any verified
  // devices) even when no executor survived.
  if (snapshot.status === 'ready' && !snapshot.incomplete &&
      !snapshot.devices.some((device) => device.executors.length > 0)) return null

  const checking = snapshot.status === 'checking'
  return (
    <section
      className="mx-auto w-full max-w-5xl space-y-3 px-4 py-2 sm:px-8"
      aria-label="本机 CLI 连接"
    >
      <SectionHeader
        level={2}
        title={(
          <>
            <Terminal aria-hidden="true" className="h-4 w-4 text-primary" />
            本机 CLI 连接
          </>
        )}
        titleClassName="flex items-center gap-2 font-medium text-foreground/90"
        actions={(
          <Button
            variant="outline"
            size="sm"
            className="h-8 gap-1.5 text-xs"
            aria-label="重新检查本机 CLI 连接"
            disabled={checking}
            onClick={() => setRefreshKey((value) => value + 1)}
          >
            {checking
              ? <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
              : <RefreshCcw aria-hidden="true" className="h-3.5 w-3.5" />}
            重新检查
          </Button>
        )}
      />

      {checking ? (
        <p role="status" className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
          <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
          正在检查本机 CLI 连接…
        </p>
      ) : snapshot.status === 'unavailable' ? (
        <InlineNotice tone="neutral" role="status">
          本机 CLI 连接当前不可用，暂时无法读取执行器状态。
        </InlineNotice>
      ) : snapshot.status === 'failed' ? (
        <InlineNotice tone="neutral" role="status">
          这次检查没有完成，暂时无法读取本机 CLI 连接。你可以稍后重新检查。
        </InlineNotice>
      ) : (
        <ExecutionRows devices={snapshot.devices} incomplete={snapshot.incomplete} />
      )}
    </section>
  )
}

function ExecutionRows({
  devices,
  incomplete,
}: {
  devices: readonly AiNativeExecutionDevice[]
  incomplete: boolean
}) {
  return (
    <div className="space-y-3">
      {incomplete ? (
        <InlineNotice tone="neutral" role="status">
          部分已确认设备的执行器状态暂时无法读取，这里只显示已验证的设备。
        </InlineNotice>
      ) : null}
      {devices.filter((device) => device.executors.length > 0).map((device, index) => (
        <ExecutionDevice
          key={`${device.deviceId}:${index}`}
          deviceId={device.deviceId}
          executors={device.executors}
        />
      ))}
    </div>
  )
}

function ExecutionDevice({
  deviceId,
  executors,
}: {
  deviceId: string
  executors: readonly TaskExecutorStatus[]
}) {
  return (
    <section aria-label={`执行设备 ${deviceId}`} data-device-id={deviceId} className="space-y-2">
      <p className="text-xs text-muted-foreground">执行设备：{deviceId}</p>
      <ListSurface asChild className="divide-y-0 border-border/70 bg-transparent">
        <ul aria-label={`执行设备 ${deviceId} 的执行器`}>
          {executors.map((executor) => {
            const reason = executor.reason ? formatExecutorReason(executor.reason.code) : undefined
            const guide = executorOfficialGuide(executor.runner, executor)
            return (
              <li
                key={executor.runner}
                data-executor-runner={executor.runner}
                data-executor-reason={executor.reason?.code}
                className="flex flex-wrap items-start gap-x-4 gap-y-2 border-b border-border/60 px-4 py-3 first:rounded-t-xl last:rounded-b-xl last:border-b-0"
              >
                <div className="min-w-0 flex-1 basis-56">
                  <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
                    <span className="truncate text-sm font-medium text-foreground/90" title={executor.label}>
                      {executor.label}
                    </span>
                    {executor.version ? (
                      <span className="shrink-0 text-xs text-muted-foreground" title={executor.version}>
                        版本 {executor.version}
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-1 text-xs leading-normal text-muted-foreground">
                    {executor.installed ? '已安装' : '未确认安装'}
                    {' · '}
                    {formatExecutorCapabilityCheck(executor)}
                  </p>
                  <p className="mt-0.5 text-xs leading-normal text-muted-foreground">
                    {formatExecutorAvailability(executor.availability)}
                    {' · '}
                    官方登录未知
                    {' · '}
                    官方额度未知
                  </p>
                  {executor.sessionRestore === 'single-turn' ? (
                    <p className="mt-1 text-xs leading-normal text-muted-foreground">会话仅支持单次执行</p>
                  ) : null}
                  {reason ? (
                    <p className="mt-1 text-xs leading-normal text-muted-foreground">
                      {reason}
                    </p>
                  ) : null}
                  {guide ? (
                    <p className="mt-1">
                      <a
                        href={guide.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
                      >
                        {guide.label}
                        <ExternalLink aria-hidden="true" className="h-3 w-3" />
                      </a>
                    </p>
                  ) : null}
                </div>
              </li>
            )
          })}
        </ul>
      </ListSurface>
    </section>
  )
}
