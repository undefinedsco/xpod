import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button, InlineNotice } from '@undefineds.co/shared-ui';
import type { XpodSolidRuntimeValue } from '../../solid/XpodSolidRuntime';

/**
 * Local Pi tool recovery is device-owned. A page only ever sees an opaque
 * reference; the parked native id, arguments and effect never cross this boundary.
 */
export interface RunToolRecoveryProps {
  runtime: XpodSolidRuntimeValue;
  webId: string;
  podIri: string;
  runId: string;
  /** Called after the API confirms a decision for the current Run/owner/Pod only. */
  onApplied?: () => void;
}

type RecoveryAction = 'confirm' | 'retry' | 'abandon';
type DecisionStatus = 'delivered' | 'duplicate';

const TOOL_RECOVERY_REFERENCE = /^tool_recovery_[a-f0-9]{32}$/u;
/** The API path parameter is the raw base-relative Run resource id, never a Pod URI. */
const CANONICAL_RUN_RESOURCE = /^(?:chat|task)\/[^/]+\/\d{4}\/\d{2}\/\d{2}\/runs\.ttl#[^#/]+$/u;

const copy = {
  loading: '正在读取本机恢复入口…',
  readFailed: '暂时无法读取本机恢复入口。请刷新后再查看。',
  localUnavailable: '这次运行在等你确认；本机没有可处理的恢复操作。',
  wrongPod: '请选择原运行所在的 Pod 后再查看。',
  waiting: '这次运行在等你确认；本机暂时没有可处理的操作。',
  delivered: '决定已提交，运行已继续。',
  duplicate: '已确认此前的决定，运行已继续。',
  closed: '该操作已经结束，无需再决定。',
  stale: '这次恢复已失效，请重新查看运行。',
  conflict: '该操作已不再等待决定，决定未重复提交。',
  rejected: '决定未确认提交，请刷新后再试。',
} as const;

const actionLabel: Record<RecoveryAction, string> = {
  confirm: '确认该操作已完成',
  retry: '重试并再次执行该操作',
  abandon: '放弃该操作',
};

/** One explicit user decision per click; there is no automatic retry or resubmit. */
export function RunToolRecovery({ runtime, webId, podIri, runId, onApplied }: RunToolRecoveryProps) {
  const pod = runtime.currentPod;
  if (runtime.webId !== webId || pod?.webId !== webId || pod.podUrl !== podIri) return null;
  // Identity is the reset boundary: a Run, owner or Pod change starts from
  // loading and no reply from the previous scope can reach the new one.
  const identity = JSON.stringify([webId, podIri, runId]);
  return <RecoveryPanel key={identity} runtime={runtime} webId={webId} podIri={podIri} runId={runId} onApplied={onApplied} />;
}

function RecoveryPanel({ runtime, webId, podIri, runId, onApplied }: RunToolRecoveryProps) {
  // A non-canonical resource id can never name a local Run, so it starts unavailable
  // and the effect never asks the API about it.
  const canonicalRun = CANONICAL_RUN_RESOURCE.test(runId);
  const [references, setReferences] = useState<readonly string[] | undefined>(canonicalRun ? undefined : []);
  const [unavailable, setUnavailable] = useState(!canonicalRun);
  const [notice, setNotice] = useState('');
  const [failure, setFailure] = useState('');
  const [pending, setPending] = useState<{ reference: string; action: RecoveryAction }>();
  const inFlight = useRef(false);
  // A reference that reached a decision (or a conflict) is never offered again in this
  // scope, even if a later refresh still lists it before the server projection catches up.
  const settled = useRef(new Set<string>());
  const scope = useRef<AbortController | undefined>(undefined);
  const runtimeRef = useRef(runtime);
  useLayoutEffect(() => { runtimeRef.current = runtime; }, [runtime]);

  const stillCurrent = (signal: AbortSignal) => {
    const current = runtimeRef.current;
    return !signal.aborted && current.webId === webId &&
      current.currentPod?.webId === webId && current.currentPod.podUrl === podIri;
  };

  const send = (signal: AbortSignal, method: 'GET' | 'POST', body?: { reference: string; action: RecoveryAction }) =>
    runtimeRef.current.fetch(new URL(`/v1/runs/${encodeURIComponent(runId)}/tool-recovery`, window.location.origin), {
      method,
      headers: body === undefined
        ? { 'X-Xpod-Pod-Url': podIri }
        : { 'Content-Type': 'application/json', 'X-Xpod-Pod-Url': podIri },
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const cancelBody = async (response: Response) => {
    await response.body?.cancel().catch(() => undefined);
  };

  const read = async (signal: AbortSignal, quiet = false) => {
    // A quiet refresh must never use a replacement runtime to revisit an expired scope.
    if (!stillCurrent(signal)) return;
    try {
      const response = await send(signal, 'GET');
      if (!stillCurrent(signal)) {
        await cancelBody(response);
        return;
      }
      if (response.status === 403) {
        // Cancellation is itself asynchronous; recheck before touching this scope's state.
        await cancelBody(response);
        if (!stillCurrent(signal)) return;
        setReferences([]); setUnavailable(true);
        if (!quiet) setFailure(copy.wrongPod);
        return;
      }
      if (response.status === 404) {
        await cancelBody(response);
        if (!stillCurrent(signal)) return;
        setReferences([]); setUnavailable(true);
        if (!quiet) setFailure('');
        return;
      }
      if (!response.ok) throw new Error('Tool recovery is unavailable');
      const body = await response.json().catch(() => undefined);
      // Parsing can resolve after the scope expires; validate only for the scope that sent it.
      if (!stillCurrent(signal)) return;
      const live = readLiveReferences(body);
      if (!live) throw new Error('Invalid tool recovery response');
      setReferences(live.filter(reference => !settled.current.has(reference)));
      setUnavailable(false);
      if (!quiet) setFailure('');
    } catch {
      if (stillCurrent(signal) && !quiet) {
        setReferences([]);
        setFailure(copy.readFailed);
      }
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    scope.current = controller;
    if (CANONICAL_RUN_RESOURCE.test(runId)) {
      const load = async () => { await read(controller.signal); };
      void load();
    }
    return () => {
      controller.abort();
      if (scope.current === controller) scope.current = undefined;
    };
    // The panel is remounted by identity; this read belongs to exactly one scope.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const submit = async (reference: string, action: RecoveryAction) => {
    const signal = scope.current?.signal;
    if (inFlight.current || !signal || !stillCurrent(signal) || !canonicalRun || !references?.includes(reference)) return;
    inFlight.current = true;
    setPending({ reference, action });
    setNotice('');
    setFailure('');
    try {
      const response = await send(signal, 'POST', { reference, action });
      if (!stillCurrent(signal)) {
        await cancelBody(response);
        return;
      }
      if (response.status === 200) {
        const result = readDecisionStatus(await response.json().catch(() => undefined));
        // The body may resolve after a Run/owner/Pod switch. Every consequence below
        // (settled bookkeeping, local state, the external callback, the quiet GET)
        // belongs to the scope that sent this POST.
        if (!stillCurrent(signal)) return;
        if (!result) throw new Error('Invalid tool recovery decision response');
        settled.current.add(reference);
        setReferences(previous => (previous ?? []).filter(item => item !== reference));
        setNotice(result === 'duplicate' ? copy.duplicate : copy.delivered);
        onApplied?.();
        // Confirm the current server state after the decision; never re-POST.
        await read(signal, true);
        return;
      }
      if (response.status === 409) {
        const conflict = readConflict(await response.json().catch(() => undefined));
        if (!stillCurrent(signal)) return;
        settled.current.add(reference);
        setReferences(previous => (previous ?? []).filter(item => item !== reference));
        setFailure(conflict === 'closed' ? copy.closed : conflict === 'stale' ? copy.stale : copy.conflict);
        return;
      }
      if (response.status === 404) {
        await cancelBody(response);
        if (!stillCurrent(signal)) return;
        setReferences([]);
        setUnavailable(true);
        setFailure(copy.localUnavailable);
        return;
      }
      if (response.status === 403) {
        await cancelBody(response);
        if (!stillCurrent(signal)) return;
        setReferences([]);
        setUnavailable(true);
        setFailure(copy.wrongPod);
        return;
      }
      throw new Error('Tool recovery decision was not accepted');
    } catch {
      if (stillCurrent(signal)) setFailure(copy.rejected);
    } finally {
      inFlight.current = false;
      if (stillCurrent(signal)) setPending(undefined);
    }
  };

  const busy = pending !== undefined;
  const live = references ?? [];
  return <section aria-label="本机 Pi 恢复" aria-busy={references === undefined} className="space-y-2 border-t pt-3 text-sm leading-normal">
    <p className="font-medium">本机 Pi 恢复</p>
    <p className="text-xs leading-normal text-muted-foreground">这次运行在本机执行时停在一个需要你决定的操作。这里不显示操作参数或本机标识。</p>
    {failure && <InlineNotice tone="destructive" role="alert">{failure}</InlineNotice>}
    {notice && <InlineNotice tone="success" role="status">{notice}</InlineNotice>}
    {!failure && references === undefined && <p role="status">{copy.loading}</p>}
    {!failure && !notice && references !== undefined && unavailable && <p className="text-muted-foreground">{copy.localUnavailable}</p>}
    {!failure && !notice && !unavailable && references !== undefined && !live.length && <p className="text-muted-foreground">{copy.waiting}</p>}
    {live.length > 0 && <p className="text-xs leading-normal text-muted-foreground">重试会再次执行同一操作，可能产生重复结果或副作用；确认不会再次执行。</p>}
    {live.map(reference => <div key={reference} className="space-y-2 rounded-md border border-border p-3">
      <div className="flex flex-wrap gap-2" role="group" aria-label="本机恢复决定">
        {(['confirm', 'retry', 'abandon'] as const).map(action => <Button key={action} type="button"
          variant="outline" disabled={busy}
          onClick={() => void submit(reference, action)}>{actionLabel[action]}</Button>)}
      </div>
    </div>)}
  </section>;
}

/**
 * Accept only the declared response: opaque references whose status is the current
 * backend's `LocalPendingToolRecovery.status` value, `'live'`. Any malformed entry
 * makes the whole reply untrusted, so no button is offered.
 */
function readLiveReferences(value: unknown): string[] | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const recoveries = (value as { recoveries?: unknown }).recoveries;
  if (!Array.isArray(recoveries)) return undefined;
  const references: string[] = [];
  for (const recovery of recoveries) {
    if (!recovery || typeof recovery !== 'object' || Array.isArray(recovery)) return undefined;
    const keys = Object.keys(recovery);
    if (keys.some(key => key !== 'reference' && key !== 'status')) return undefined;
    const { reference, status } = recovery as { reference?: unknown; status?: unknown };
    if (typeof reference !== 'string' || !TOOL_RECOVERY_REFERENCE.test(reference)) return undefined;
    if (typeof status !== 'string') return undefined;
    if (status !== 'live') continue;
    if (!references.includes(reference)) references.push(reference);
  }
  return references;
}

function readDecisionStatus(value: unknown): DecisionStatus | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const status = (value as { status?: unknown }).status;
  return status === 'delivered' || status === 'duplicate' ? status : undefined;
}

function readConflict(value: unknown): 'closed' | 'stale' | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const status = (value as { status?: unknown }).status;
  return status === 'closed' || status === 'stale' ? status : undefined;
}
