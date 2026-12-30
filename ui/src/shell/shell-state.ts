import type { SolidDatabase } from '@undefineds.co/drizzle-solid';
import { approvalResource, inboxNotificationResource, runResource, taskResource, threadResource } from '@undefineds.co/models';
import type { ShellAttentionItem, ShellAttentionSnapshot } from '@undefineds.co/extension-sdk';
import { decideApprovalRequest } from '../../../src/shared/pod-approval-decision';
import {
  isRunApprovalLabel, readRunApprovalDeliveryMarker, RUN_APPROVAL_DELIVERY_METADATA,
  type RunApprovalDeliveryMarker, type RunApprovalReceiptStatus,
} from '../../../src/shared/run-approval-delivery-marker';

type DateValue = Date | string | null;
interface Approval { toolCallId?: string; thread?: string | null; id: string; status: string; toolName?: string; risk?: string; expiresAt?: DateValue }
interface Inbox { id: string; actor?: string | null; object: string; createdAt: DateValue }
interface Run {
  metadata?: unknown; thread?: string | null; id: string; status: string; task?: string | null; prompt?: string | null;
  /** The Pod-relative Run id the execution device knows, as the Tasks API projects it. */
  resourceId?: string;
}
interface Task { id: string; title?: string | null; createdAt: DateValue }

const RUN_PROJECTION_METADATA = 'xpodRunProjection';

/** UI-only delivery facts; the extension-sdk attention contract stays unchanged. */
export interface ShellDeviceDeliveryReceipt {
  approvalId: string;
  status: RunApprovalReceiptStatus;
  at: number;
}

/**
 * Attention rows derived from the Run's current device+attempt binding carry
 * private projection flags. Consumers outside this module see a normal
 * `ShellAttentionItem`; only this UI needs to know it must not call the legacy
 * whole-turn continuation entry.
 */
export interface ShellDeviceAttentionItem extends ShellAttentionItem {
  deviceApproval?: true;
  deviceApprovalDecision?: 'approved' | 'rejected';
  deviceApprovalReceipt?: ShellDeviceDeliveryReceipt;
  /**
   * The execution device's own id of this open request (the Approval row's
   * `toolCallId`) and its Run, used only to ask that device for the detail it
   * keeps privately. Whether the detail is readable is the device's answer.
   */
  deviceApprovalId?: string;
  deviceRunId?: string;
}

export function isDeviceApprovalAttention(item: ShellAttentionItem): item is ShellDeviceAttentionItem {
  return (item as ShellDeviceAttentionItem).deviceApproval === true;
}

interface DeviceApprovalMatch {
  approval: Approval;
  receipt?: ShellDeviceDeliveryReceipt;
}

type JsonRecord = Record<string, unknown>;

export const emptyShellSnapshot = (): ShellAttentionSnapshot => ({ attention: [], activity: [], inProgress: [], inbox: [] });
export function isActionableApproval(approval: { status: string; expiresAt?: DateValue }, now = Date.now()): boolean {
  return ['pending', 'handling'].includes(approval.status) && (!approval.expiresAt || new Date(approval.expiresAt).getTime() > now);
}
const dateString = (value?: DateValue) => value ? new Date(value).toISOString() : '';
const runHref = (run: Run) => `/tasks?run=${encodeURIComponent(run.id)}`;

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** ORM `object` columns are normally hydrated objects; tolerate a JSON string from legacy/raw reads. */
function recordValue(value: unknown): JsonRecord | undefined {
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return isRecord(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return isRecord(value) ? value : undefined;
}

function readDeliveryMarker(value: unknown): RunApprovalDeliveryMarker | undefined {
  try {
    return readRunApprovalDeliveryMarker(value);
  } catch {
    return undefined;
  }
}

function readRunProjection(value: unknown): { deviceId: string; attemptId: string } | undefined {
  const marker = recordValue(value);
  if (!marker || typeof marker.version !== 'number' || !Number.isSafeInteger(marker.version) || marker.version < 0) return undefined;
  if (typeof marker.digest !== 'string' || !/^[a-f0-9]{64}$/u.test(marker.digest)) return undefined;
  if (!isRunApprovalLabel(marker.deviceId) || !isRunApprovalLabel(marker.attemptId)) return undefined;
  return { deviceId: marker.deviceId, attemptId: marker.attemptId };
}

/** A committed device projection owns the Run even if its delivery marker is stale or malformed. */
function isDeviceProjectedRun(run: Run): boolean {
  const metadata = recordValue(run.metadata);
  return Boolean(metadata && readRunProjection(metadata[RUN_PROJECTION_METADATA]));
}

/**
 * The delivery marker is usable only when its device+attempt pair is the Run's
 * current `xpodRunProjection` pair. A replaced attempt therefore never inherits
 * the previous attempt's bindings or receipts.
 */
function currentDeviceDelivery(run: Run): RunApprovalDeliveryMarker | undefined {
  const metadata = recordValue(run.metadata);
  if (!metadata) return undefined;
  const projection = readRunProjection(metadata[RUN_PROJECTION_METADATA]);
  const delivery = readDeliveryMarker(metadata[RUN_APPROVAL_DELIVERY_METADATA]);
  if (!projection || !delivery) return undefined;
  return delivery.deviceId === projection.deviceId && delivery.attemptId === projection.attemptId ? delivery : undefined;
}

/** Linked values are canonical Thread ids; an unscoped label is never enough. */
function sameThread(left: string | null | undefined, right: string | null | undefined): boolean {
  return Boolean(left && right && left === right);
}

/**
 * Approval IRI -> canonical Thread ids of every Run delivery marker that bound
 * it, even from a replaced attempt. Legacy fallback is suppressed only on the
 * same Thread, so an unrelated Thread's legacy Approval is unaffected.
 */
function deliveryBoundThreads(runs: Run[]): Map<string, Set<string>> {
  const bound = new Map<string, Set<string>>();
  for (const run of runs) {
    const metadata = recordValue(run.metadata);
    const delivery = metadata ? readDeliveryMarker(metadata[RUN_APPROVAL_DELIVERY_METADATA]) : undefined;
    if (!delivery || !run.thread) continue;
    for (const approval of Object.values(delivery.bindings)) {
      const threads = bound.get(approval) ?? new Set<string>();
      threads.add(run.thread);
      bound.set(approval, threads);
    }
  }
  return bound;
}

function deliveryBoundOnThread(approval: Approval, run: Run, bound: Map<string, Set<string>>): boolean {
  return Boolean(run.thread && bound.get(approval.id)?.has(run.thread));
}

/**
 * One Approval bound by this Run's current device+attempt marker: the exact
 * Approval IRI, the same native toolCallId and the same canonical Thread must
 * all agree. A receipt is attached only when it names that same Approval.
 */
function deviceApprovalMatch(run: Run, approval: Approval): DeviceApprovalMatch | undefined {
  const delivery = currentDeviceDelivery(run);
  if (!delivery || !approval.toolCallId) return undefined;
  const boundApproval = delivery.bindings[approval.toolCallId];
  if (boundApproval !== approval.id || !sameThread(approval.thread, run.thread)) return undefined;
  const receipt = delivery.receipts[approval.toolCallId];
  return {
    approval,
    receipt: receipt && receipt.approval === approval.id
      ? { approvalId: receipt.approval, status: receipt.status, at: receipt.at }
      : undefined,
  };
}

function deviceApprovalMatches(run: Run, approvals: Approval[]): DeviceApprovalMatch[] {
  return approvals.map(approval => deviceApprovalMatch(run, approval)).filter((match): match is DeviceApprovalMatch => Boolean(match));
}

function runWaitingToolCallId(run: Run): string | undefined {
  const metadata = recordValue(run.metadata);
  const waiting = metadata && recordValue(metadata.waitingTool);
  const requestId = waiting?.requestId;
  return typeof requestId === 'string' ? requestId : undefined;
}
function approvalMatchesLegacyCheckpoint(approval: Approval, run: Run): boolean {
  return Boolean(approval.thread && approval.toolCallId
    && approval.thread === run.thread && approval.toolCallId === runWaitingToolCallId(run));
}
function approvalMatchesCheckpoint(approval: Approval, run: Run, deliveryBound: Map<string, Set<string>>): boolean {
  // An Approval published in a delivery marker is device-owned. A committed
  // device projection, a stale attempt marker or a foreign-thread marker must
  // never be reinterpreted through the legacy whole-turn checkpoint.
  if (isDeviceProjectedRun(run) || deliveryBoundOnThread(approval, run, deliveryBound)) {
    return Boolean(deviceApprovalMatch(run, approval));
  }
  return approvalMatchesLegacyCheckpoint(approval, run) || Boolean(deviceApprovalMatch(run, approval));
}
/** The Run a request is actionable against, while never crossing onto a device-owned or foreign Thread. */
function findApprovalRun(approval: Approval, runs: Run[], deliveryBound: Map<string, Set<string>>): Run | undefined {
  const device = runs.find(run => deviceApprovalMatch(run, approval));
  if (device) return device.status === 'waiting_input' ? device : undefined;
  return runs.find(run => !isDeviceProjectedRun(run) && !deliveryBoundOnThread(approval, run, deliveryBound)
    && run.status === 'waiting_input' && approvalMatchesLegacyCheckpoint(approval, run));
}
function approvalHref(approval: Approval, inbox: Inbox[], runs: Run[], deliveryBound: Map<string, Set<string>>): string {
  const request = `approval=${encodeURIComponent(approval.id)}`;
  if (inbox.some(item => item.object === approval.id)) return `/inbox?${request}`;
  const run = findApprovalRun(approval, runs, deliveryBound);
  return run ? `${runHref(run)}&${request}` : `/inbox?${request}`;
}
function deviceReceiptTitle(receipt: ShellDeviceDeliveryReceipt): string {
  return receipt.status === 'closed'
    ? '审批已保存，设备已结束本次等待'
    : '审批已送达设备，等待设备继续';
}
export function projectShellState({ approvals, inbox, runs, tasks }: { approvals: Approval[]; inbox: Inbox[]; runs: Run[]; tasks: Task[] }): ShellAttentionSnapshot {
  const terminalStatuses = new Set(['completed', 'failed', 'cancelled']);
  const deliveryBound = deliveryBoundThreads(runs);
  const pending = approvals.filter(row => {
    if (!isActionableApproval(row)) return false;
    const relatedRuns = runs.filter(run => approvalMatchesCheckpoint(row, run, deliveryBound));
    // A terminal run hides its obsolete request without changing the decision.
    // Reused checkpoint IDs remain visible while any matching run is active.
    return relatedRuns.length === 0 || relatedRuns.some(run => !terminalStatuses.has(run.status));
  });
  const attention: ShellAttentionItem[] = [
    ...pending.map(row => {
      // Device ownership is independent of the Run's current status: a bound
      // request must never fall back to the legacy whole-turn continuation just
      // because its Run is momentarily projected without a waiting status.
      const deviceRun = runs.find(run => deviceApprovalMatch(run, row));
      const run = deviceRun ? (deviceRun.status === 'waiting_input' ? deviceRun : undefined) : findApprovalRun(row, runs, deliveryBound);
      const deviceMatch = deviceRun ? deviceApprovalMatch(deviceRun, row) : undefined;
      // A legacy-shaped request bound to a device Run or a stale delivery marker
      // must still be decided without posting the whole turn to `/api/tasks/resume`.
      const deviceOwned = Boolean(deviceRun || (run && (isDeviceProjectedRun(run) || deliveryBoundOnThread(row, run, deliveryBound))));
      const item: ShellDeviceAttentionItem = {
        id: row.id, approvalId: row.id, thread: row.thread || undefined, run: run?.id,
        title: row.toolName || '访问申请', kind: 'approval' as const, href: approvalHref(row, inbox, runs, deliveryBound),
        risk: row.risk, toolName: row.toolName, expiresAt: dateString(row.expiresAt) || undefined,
        ...(deviceOwned ? { deviceApproval: true as const } : {}),
        ...(deviceMatch?.receipt ? { deviceApprovalReceipt: deviceMatch.receipt } : {}),
        ...(deviceRun?.resourceId && row.toolCallId ? { deviceApprovalId: row.toolCallId, deviceRunId: deviceRun.resourceId } : {}),
      };
      return item;
    }),
    ...runs.filter(row => ['failed', 'waiting_input'].includes(row.status)).map(row => {
      // Any device-projected Run is reconciled by its execution device, even
      // before its first binding appears or while an older attempt's marker is
      // present; never reinterpret it through the legacy whole-turn checkpoint.
      const deviceProjected = isDeviceProjectedRun(row);
      const deviceMatches = deviceApprovalMatches(row, approvals);
      const deviceDecision = deviceMatches.find(match => ['approved', 'rejected'].includes(match.approval.status));
      // Legacy recovery is synthesized only for a legacy checkpoint, never for a device-owned Run.
      const legacyDecision = deviceProjected ? undefined : approvals.find(approval => ['approved', 'rejected'].includes(approval.status)
        && !deliveryBoundOnThread(approval, row, deliveryBound) && approvalMatchesLegacyCheckpoint(approval, row));
      const title = row.status === 'failed' ? '运行失败'
        : deviceDecision ? (deviceDecision.receipt ? deviceReceiptTitle(deviceDecision.receipt) : '审批已保存，等待设备处理')
          : legacyDecision ? '审批已保存，运行待处理' : '运行在等你确认';
      const decidedApprovalId = row.status === 'waiting_input'
        ? deviceDecision?.approval.id ?? legacyDecision?.id
        : undefined;
      const item: ShellDeviceAttentionItem = {
        id: row.id, run: row.id, thread: row.thread || undefined,
        // TasksPage treats this as a persisted decision pointer. Device rows are
        // flagged so the shell never turns it back into a legacy recovery action.
        ...(decidedApprovalId ? { resumeApproval: decidedApprovalId } : {}),
        title, kind: 'run' as const, href: runHref(row),
        ...(deviceProjected ? { deviceApproval: true as const } : {}),
        ...(deviceDecision ? { deviceApprovalDecision: deviceDecision.approval.status as 'approved' | 'rejected' } : {}),
        ...(deviceDecision?.receipt ? { deviceApprovalReceipt: deviceDecision.receipt } : {}),
      };
      return item;
    }),
  ];
  return {
    attention,
    activity: tasks.map(row => ({ id: `task:${row.id}`, title: `新建任务：${row.title || '未命名任务'}`, href: `/tasks?task=${encodeURIComponent(row.id)}`, createdAt: dateString(row.createdAt) })).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    inProgress: runs.filter(row => row.status === 'running').map(row => ({ id: row.id, title: row.prompt || '任务运行中', href: runHref(row) })),
    inbox: inbox.map(row => ({ id: row.id, actor: row.actor || undefined, object: row.object, createdAt: dateString(row.createdAt), approvalId: pending.find(approval => approval.id === row.object)?.id })).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
  };
}
export function markActivitiesRead(snapshot: ShellAttentionSnapshot): ShellAttentionSnapshot {
  return { ...snapshot, activity: snapshot.activity.map(item => ({ ...item, read: true })) };
}
export async function readShellSnapshot<TSchema extends Record<string, unknown> = Record<string, never>>(db: SolidDatabase<TSchema>): Promise<ShellAttentionSnapshot> {
  const [approvals, inbox, runs, tasks] = await Promise.all([
    db.select().from(approvalResource), db.select().from(inboxNotificationResource), db.select().from(runResource), db.select().from(taskResource),
  ]);
  // Linked reads are absolute IRIs while the Tasks API projects relations as
  // base-relative ids. Collapse only when the id resolves back to the exact same
  // IRI through this database's verified storage binding, and keep foreign IRIs
  // absolute so an unrelated Pod's Thread can never match.
  const canonicalThread = (thread: string | null | undefined) => {
    if (!thread) return thread;
    try {
      const iri = threadResource.resolveIriForDatabase(db, thread) ?? thread;
      const ref = threadResource.parseRef(iri)?.resourceId;
      return ref && threadResource.buildIriForDatabase(db, ref) === iri ? ref : iri;
    } catch {
      // An unbound database cannot prove the identity; keep the read-only value.
      return thread;
    }
  };
  return projectShellState({
    approvals: (approvals as Approval[]).map(row => ({ ...row, id: db.resolveRowIri(approvalResource, { ...row }), thread: canonicalThread(row.thread) })),
    inbox: (inbox as Inbox[]).map(row => ({ ...row, id: db.resolveRowIri(inboxNotificationResource, { ...row }) })),
    runs: (runs as Run[]).map(row => ({
      ...row, resourceId: row.id, id: db.resolveRowIri(runResource, { ...row }), thread: canonicalThread(row.thread),
    })),
    tasks: (tasks as Task[]).map(row => ({ ...row, id: db.resolveRowIri(taskResource, { ...row }) })),
  });
}
export async function decideApproval(authenticatedFetch: typeof fetch, iri: string, webId: string, decision: 'approved' | 'rejected', isCurrent = () => true): Promise<void> {
  const result = await decideApprovalRequest({ approval: iri, decisionBy: webId, decision, authenticatedFetch, isCurrent });
  if (result.status === 'decided') return;
  const messages = {
    conflict: '申请已被其他入口处理，请刷新后查看。',
    not_found: '申请不存在，请刷新。',
    not_actionable: '申请已处理、过期或当前身份无权处理，请刷新。',
    unavailable: '此 Pod 尚不支持安全审批，请稍后重试。',
  };
  throw new Error(messages[result.status]);
}
