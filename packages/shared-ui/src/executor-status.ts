const availability = new Map([
  ['unavailable', '启动检查未通过'],
  ['update-required', '版本需要更新'],
  ['unverified', '真实运行未验证'],
])

/**
 * Static, product-owned guides for the executors Xpod can name exactly.
 *
 * The URL is never supplied by a status response, a probe or a Task: those
 * untrusted payloads only say whether the reviewed client is missing or needs
 * an update. The presentation layer owns the official destination so a forged
 * response cannot turn an executor row into an arbitrary external link.
 */
const officialGuides: Readonly<Record<string, Readonly<Record<ExecutorOfficialGuideKind, string>>>> = {
  'acp:agy': {
    install: 'https://antigravity.google/docs/getting-started?tab=cli',
    update: 'https://antigravity.google/docs/cli/commands/changelog',
  },
  'acp:claude': {
    install: 'https://code.claude.com/docs/en/setup',
    update: 'https://code.claude.com/docs/en/setup#update-manually',
  },
}

export type ExecutorOfficialGuideKind = 'install' | 'update'

export interface ExecutorOfficialGuide {
  kind: ExecutorOfficialGuideKind
  href: string
  label: string
}

const officialGuideLabels: Readonly<Record<ExecutorOfficialGuideKind, string>> = {
  install: '官方安装指南',
  update: '官方更新指南',
}

/**
 * Whether this status should offer an installation or update guide.
 *
 * Only facts the probe established may select a guide: an explicit
 * `not-installed`, or an unexplained absence from the reviewed inventory, is a
 * missing client. An installed client with an update-shaped verdict
 * (`update-required`, `upgrade-required`, `capability-missing`) needs an
 * update. Every other outcome (`isolation-failed`, `probe-inconclusive`,
 * `review-missing`, plain `unverified`) stays link-free, because reinstalling
 * or updating is not the established remedy for it.
 */
export function executorOfficialGuideKind(
  status: Pick<{ installed: boolean; availability: string }, 'installed' | 'availability'> & {
    reason?: { code: string }
  },
): ExecutorOfficialGuideKind | undefined {
  if (status.reason?.code === 'not-installed') return 'install'
  if (!status.installed && !status.reason) return 'install'
  if (status.availability === 'update-required' ||
      status.reason?.code === 'upgrade-required' ||
      status.reason?.code === 'capability-missing') return 'update'
  return undefined
}

/** The fixed official guide for one runner at its current status, if any. */
export function executorOfficialGuide(
  runner: string,
  status: Pick<{ installed: boolean; availability: string }, 'installed' | 'availability'> & {
    reason?: { code: string }
  },
): ExecutorOfficialGuide | undefined {
  const guides = officialGuides[runner]
  if (!guides) return undefined
  const kind = executorOfficialGuideKind(status)
  return kind ? { kind, href: guides[kind], label: officialGuideLabels[kind] } : undefined
}

const reasons = new Map([
  ['not-installed', '没有找到已审核的执行器，请先在本机安装并登记。'],
  ['review-missing', '本机缺少已审核的执行器清单，请重新检查安装。'],
  ['upgrade-required', '执行器版本与已审核版本不一致，请更新后重新检查。'],
  ['capability-missing', '缺少任务所需的 ACP 能力，请更新执行器后重新检查。'],
  ['isolation-failed', '系统沙箱隔离检查未通过，当前无法安全启动。'],
  ['probe-inconclusive', '这次检查没有完成，暂时无法确认执行器状态，请稍后重新检查。'],
  ['auth-unconfirmed', '官方登录尚未确认，请先在该执行器中登录。'],
  ['scope-missing', '还没有授权这个任务使用的工作区，请先完成授权。'],
  ['entitlement-required', '云端执行尚未对此账号开放。'],
  ['quota-exhausted', '本账号的云端执行用量已达上限，暂时无法启动新的运行。'],
  ['concurrency-limit', '本账号正在云端运行的任务已达上限，请等待当前运行结束后再试。'],
])

export function formatExecutorAvailability(status: string): string {
  return availability.get(status) ?? '执行器状态待确认'
}

export function formatExecutorCapabilityCheck(status: { probed: boolean; availability: string }): string {
  if (!status.probed) return '能力待确认'
  return status.availability === 'unverified' ? '已通过能力检查' : '已完成能力协商'
}

export function formatExecutorReason(code: string): string {
  return reasons.get(code) ?? '本机检查未通过，暂时无法使用这个执行器。'
}

export function isKnownExecutorReason(code: string): boolean {
  return reasons.has(code)
}
