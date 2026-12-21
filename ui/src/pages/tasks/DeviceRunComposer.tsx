import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { runResource, threadRepository } from '@undefineds.co/models';
import { createTasksClient, type CreateTask } from '@undefineds.co/tasks';
import { Button, Dialog, DialogContent, DialogHeader, DialogTitle, formatExecutorReason, Input, NativeSelect, Textarea } from '@undefineds.co/shared-ui';
import { startHostedPiSession } from './hosted-session';
import { NativeRunHistory } from './NativeRunHistory';
import { RunHandoffReports } from './RunHandoffReports';
import {
  discoverPairedRunDevices, parseApprovedRunDevice, publishPendingRunProjection, RUN_DEVICE_PAIRINGS_PATH,
  type UnavailableRunDevice,
} from './paired-run-devices';
import type { XpodSolidRuntimeValue } from '../../solid/XpodSolidRuntime';
import {
  BrowserDeviceRunOutbox, canContinueRun, type ApprovedRunDevice, type BrowserRunDispatch, type BrowserRunStatus,
  type RunContinuation,
} from './device-run-outbox';

function readRunContinuation(value: unknown, runId: string, podIri: string): RunContinuation {
  const source = (value as { continuation?: Partial<RunContinuation> } | null)?.continuation;
  const projection = source?.projection;
  const native = typeof projection?.runner === 'string' && /^acp:[a-z][a-z0-9-]*$/u.test(projection.runner);
  const pi = projection?.runner === 'pi:pi';
  if (source?.runId !== runId || typeof source.targetDeviceId !== 'string' || !source.targetDeviceId ||
      source.targetDeviceId.length > 256 || source.targetDeviceId.trim() !== source.targetDeviceId ||
      !projection || (!pi && !native) || typeof projection.thread !== 'string' ||
      !projection.thread.startsWith(podIri) || !URL.canParse(projection.thread) ||
      typeof projection.workspace !== 'string' || !projection.workspace.startsWith(podIri) || !URL.canParse(projection.workspace)) {
    throw new Error('Run belongs to another execution scope');
  }
  return {
    runId, targetDeviceId: source.targetDeviceId,
    projection: { thread: projection.thread, workspace: projection.workspace, runner: projection.runner },
    ...((native || pi) && { locateDevice: true as const }),
  };
}

function createDispatch(
  targetDeviceId: string, choice: Pick<ApprovedRunDevice['workspaces'][number], 'runner' | 'workspace'>,
  pod: string, previous?: RunContinuation,
): BrowserRunDispatch {
  const requestId = crypto.randomUUID();
  const createdAt = Math.floor(Date.now() / 1000);
  const thread = previous?.projection.thread ?? threadRepository.iriForChat(pod, 'default', `thread_${requestId}`);
  return {
    requestId,
    runId: runResource.buildId({ id: `run_${requestId}`, thread, createdAt: new Date(createdAt * 1000) }),
    targetDeviceId,
    projection: {
      runner: choice.runner, workspace: choice.workspace, thread, createdAt,
      ...(previous ? { continueFrom: previous.runId } : { createThread: true }),
    },
  };
}

function handoffInput(prompt: string, summary: string, links: string, podIri: string): string | undefined {
  const artifacts = [...new Set(links.split(/\r?\n/u).map(link => link.trim()).filter(Boolean))];
  if (artifacts.some(link => {
    if (!URL.canParse(link) || /%2f|%5c/iu.test(link)) return true;
    const url = new URL(link);
    return url.href !== link || !url.href.startsWith(podIri) || Boolean(url.username || url.password || url.search);
  })) return undefined;
  const sections = [`任务\n${prompt}`, `交接摘要\n${summary.trim()}`];
  if (artifacts.length) sections.push(`所选 Pod 交付物\n${artifacts.join('\n')}`);
  return sections.join('\n\n');
}

export function DeviceRunComposer({ runtime, webId, podIri, continuationRunId, onScheduleCreated, onReplayPendingBoundRuns, pendingReplayToken, pendingBoundRunCount }: {
  runtime: XpodSolidRuntimeValue;
  webId: string;
  podIri: string;
  continuationRunId?: string;
  onScheduleCreated?: () => void;
  /**
   * Replay persisted manual Task outbox entries with the devices this cycle just
   * verified. It runs inside the existing load/online/visible/periodic reconnect
   * and never owns a timer, a store or an approval read of its own.
   */
  onReplayPendingBoundRuns?: (found: {
    devices: ApprovedRunDevice[];
    routeResults: NonNullable<Awaited<ReturnType<typeof discoverPairedRunDevices>>['routeResults']>;
    pairs: Awaited<ReturnType<typeof discoverPairedRunDevices>>['pairs'];
  }) => Promise<void>;
  /** Changes when the page recovered new entries, to start a replay immediately. */
  pendingReplayToken?: number;
  /** Keeps the existing periodic reconnect alive while bound entries are pending. */
  pendingBoundRunCount?: number;
}) {
  const runtimeRef = useRef(runtime);
  useLayoutEffect(() => { runtimeRef.current = runtime; }, [runtime]);
  const queue = useRef<BrowserDeviceRunOutbox | null>(null);
  const retry = useRef<(() => void) | null>(null);
  const replayBoundRuns = useRef<typeof onReplayPendingBoundRuns>(undefined);
  const pendingBoundRunCountRef = useRef(pendingBoundRunCount ?? 0);
  useLayoutEffect(() => { replayBoundRuns.current = onReplayPendingBoundRuns; }, [onReplayPendingBoundRuns]);
  useLayoutEffect(() => { pendingBoundRunCountRef.current = pendingBoundRunCount ?? 0; }, [pendingBoundRunCount]);
  const [devices, setDevices] = useState<ApprovedRunDevice[]>([]);
  const [reachableDevices, setReachableDevices] = useState<ApprovedRunDevice[]>([]);
  const [pairings, setPairings] = useState<Awaited<ReturnType<typeof discoverPairedRunDevices>>['pairs']>(null);
  const [pairDeviceId, setPairDeviceId] = useState('');
  const [pairingBusy, setPairingBusy] = useState(false);
  const changePairing = useRef<((method: 'POST' | 'DELETE', id: string) => Promise<void>) | null>(null);
  const [runs, setRuns] = useState<BrowserRunStatus[]>([]);
  const [open, setOpen] = useState(false);
  const [choiceId, setChoiceId] = useState('');
  const [continuing, setContinuing] = useState<RunContinuation>();
  // An open continuation needs fresh reachability even before any input is queued.
  const watchContinuation = useRef(false);
  const continuationOpen = open && continuing !== undefined;
  useLayoutEffect(() => { watchContinuation.current = continuationOpen; }, [continuationOpen]);
  const [handoff, setHandoff] = useState<RunContinuation>();
  const [handoffSummary, setHandoffSummary] = useState('');
  const [handoffLinks, setHandoffLinks] = useState('');
  const [body, setBody] = useState('');
  const [schedule, setSchedule] = useState<'once' | 'interval' | 'cron' | 'event'>('once');
  const [intervalMinutes, setIntervalMinutes] = useState(60);
  const [scheduleTime, setScheduleTime] = useState('09:00');
  const [eventName, setEventName] = useState('');
  const [savedSchedule, setSavedSchedule] = useState(false);
  const createSchedule = useRef<((device: ApprovedRunDevice, draft: CreateTask) => Promise<void>) | null>(null);
  const startHosted = useRef<((device: ApprovedRunDevice, workspace: string, input: string) => Promise<void>) | null>(null);
  const [unavailableDevice, setUnavailableDevice] = useState<UnavailableRunDevice>();
  const [hostedStarted, setHostedStarted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!continuationRunId) return;
    const controller = new AbortController();
    const load = async () => {
      const url = new URL(`/v1/runs/${encodeURIComponent(continuationRunId)}/continuation`, window.location.origin);
      const response = await runtimeRef.current.fetch(url, {
        headers: { 'X-Xpod-Pod-Url': podIri }, credentials: 'omit', redirect: 'error', cache: 'no-store',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6_000)]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('Run continuation is unavailable');
      }
      const source = readRunContinuation(await response.json(), continuationRunId, podIri);
      const current = runtimeRef.current;
      controller.signal.throwIfAborted();
      if (current.webId !== webId || current.currentPod?.podUrl !== podIri) return;
      setContinuing(source);
      setSchedule('once');
      setError('');
      setOpen(true);
    };
    void load().catch(() => {
      if (!controller.signal.aborted) {
        setContinuing(undefined);
        setError('无法打开此续作链接。请确认已选中原任务的 Pod。');
        setOpen(true);
      }
    });
    return () => controller.abort();
  }, [continuationRunId, podIri, webId]);

  useEffect(() => {
    if (typeof indexedDB === 'undefined' || !globalThis.crypto?.randomUUID) return;
    const outbox = new BrowserDeviceRunOutbox(webId, podIri);
    const controller = new AbortController();
    queue.current = outbox;
    const origin = window.location.origin;
    const activeSession = () => {
      controller.signal.throwIfAborted();
      const current = runtimeRef.current;
      if (current.webId !== webId || current.currentPod?.podUrl !== podIri) throw new Error('Run origin session changed');
      return current;
    };
    const headers = { 'Content-Type': 'application/json', 'X-Xpod-Pod-Url': podIri };
    let draining = false;
    let retryRequested = false;
    let needsRetry = false;
    let waitingForPairing = false;
    let remembered: ApprovedRunDevice[] = [];
    const readProgress = async () => {
      const currentRuns = await outbox.statuses();
      activeSession();
      setRuns(currentRuns);
      needsRetry = currentRuns.some(run => !run.accepted || !run.podRecorded);
    };
    const reconnect = async () => {
      if (controller.signal.aborted) return;
      if (draining) {
        retryRequested = true;
        return;
      }
      draining = true;
      try {
        await readProgress();
        const current = activeSession();
        const found = await discoverPairedRunDevices({
          origin, podIri, fetch: current.fetch, signal: controller.signal, remembered, parseDevice: parseApprovedRunDevice,
        });
        activeSession();
        if (found.pairs !== undefined) {
          setPairings(found.pairs);
          waitingForPairing = Boolean(found.pairs?.pairings.some(pair => !pair.needsRepair &&
            (!pair.route || !found.devices.some(device => device.pairing?.id === pair.id))));
        }
        remembered = found.choices;
        setDevices(remembered);
        setUnavailableDevice(found.unavailable);
        setReachableDevices(found.devices);
        await outbox.rememberDevices(remembered);
        // Recover persisted manual Task entries with the devices this cycle just
        // verified. It shares this cycle's lifecycle, so there is no second timer
        // and no independent storage; a failure leaves the entries for next time.
        if (replayBoundRuns.current) {
          await replayBoundRuns.current({ devices: found.devices, routeResults: found.routeResults ?? [], pairs: found.pairs })
            .catch(() => undefined);
          activeSession();
        }
        await outbox.flush({
          devices: found.devices, signal: controller.signal, onProgress: readProgress,
          publish(metadata) {
            const current = activeSession() as XpodSolidRuntimeValue;
            // The ad-hoc browser outbox and the manual Task outbox share one
            // bodyless publisher, so auth and transport rules cannot drift apart.
            return publishPendingRunProjection({
              runtime: current, origin, podIri, body: metadata, signal: controller.signal,
              assertCurrent: () => { activeSession(); },
            });
          },
          async checkNativeContinuation(run, device) {
            const response = await activeSession().fetch(new URL('/v1/runs/continuation-check', device.pairing?.origin ?? origin), {
              method: 'POST', headers, credentials: 'omit', redirect: 'error', cache: 'no-store', body: JSON.stringify(run),
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6_000)]),
            });
            await response.body?.cancel();
            activeSession();
            return response.status === 204;
          },
          async deliver(run, device) {
            const response = await activeSession().fetch(new URL('/v1/runs/dispatch', device.pairing?.origin ?? origin), {
              method: 'POST', headers, credentials: 'omit', redirect: 'error', cache: 'no-store', body: JSON.stringify(run),
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6_000)]),
            });
            if (response.status !== 200) {
              await response.body?.cancel();
              throw new Error('Execution device could not confirm the Run');
            }
            return response.json();
          },
        });
        await readProgress();
      } catch {
        if (!controller.signal.aborted) setError('暂时无法读取或更新此浏览器的待发记录。');
      } finally {
        draining = false;
        if (retryRequested) {
          retryRequested = false;
          void reconnect();
        }
      }
    };
    retry.current = () => { void reconnect(); };
    const reconnectOnVisibility = () => { if (!document.hidden) void reconnect(); };
    window.addEventListener('online', retry.current);
    document.addEventListener('visibilitychange', reconnectOnVisibility);
    const timer = window.setInterval(() => {
      if (needsRetry || waitingForPairing || watchContinuation.current || pendingBoundRunCountRef.current > 0) {
        reconnectOnVisibility();
      }
    }, 15_000);
    changePairing.current = async (method, id) => {
      const path = method === 'POST' ? RUN_DEVICE_PAIRINGS_PATH : `${RUN_DEVICE_PAIRINGS_PATH}/${encodeURIComponent(id)}`;
      const response = await activeSession().fetch(new URL(path, origin), {
        method, headers, credentials: 'omit', redirect: 'error', cache: 'no-store',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6_000)]),
        ...(method === 'POST' && { body: JSON.stringify({ deviceId: id }) }),
      });
      await response.body?.cancel();
      activeSession();
      if (!response.ok) throw new Error('Device pairing could not be saved');
      await reconnect();
    };
    createSchedule.current = async (device, draft) => {
      const found = await discoverPairedRunDevices({
        origin, podIri, fetch: activeSession().fetch, signal: controller.signal, remembered, parseDevice: parseApprovedRunDevice,
      });
      // Re-read the catalogue immediately before creating: the device must still
      // advertise scheduling for this exact runner and workspace. A local choice
      // creates on this origin; a paired one creates on its confirmed route.
      const verified = found.devices.find(candidate => candidate.deviceId === device.deviceId &&
        candidate.pairing?.id === device.pairing?.id &&
        candidate.pairing?.origin === device.pairing?.origin && candidate.acceptsManagedSchedules === true &&
        candidate.workspaces.some(choice => choice.runner === draft.runner && choice.workspace === draft.workspace));
      if (!verified) throw new Error('The scheduled device is no longer approved');
      const client = createTasksClient({
        baseUrl: verified.pairing?.origin ?? origin,
        fetch: (url, init) => activeSession().fetch(url, {
          ...init, headers, credentials: 'omit', redirect: 'error', cache: 'no-store',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]),
        }),
      });
      await client.create(draft);
      activeSession();
    };
    // A hosted location has no device outbox: this origin admits the session,
    // writes its first input to the owner's Pod and runs it.
    startHosted.current = async (device, workspace, input) => {
      if (device.hosting !== 'cloud' || device.pairing) throw new Error('Only this origin hosts sessions');
      await startHostedPiSession({
        fetch: activeSession().fetch, origin, podIri, deviceId: device.deviceId, workspace, input, signal: controller.signal,
      });
      activeSession();
    };
    void outbox.rememberedDevices().then(saved => {
      remembered = saved;
      if (!controller.signal.aborted) setDevices(saved);
      return reconnect();
    }).catch(() => {
      if (!controller.signal.aborted) setError('此浏览器无法保存待发记录。');
    });
    return () => {
      controller.abort();
      window.clearInterval(timer);
      if (retry.current) window.removeEventListener('online', retry.current);
      document.removeEventListener('visibilitychange', reconnectOnVisibility);
      retry.current = null;
      changePairing.current = null;
      createSchedule.current = null;
      startHosted.current = null;
      queue.current = null;
      outbox.close();
    };
  }, [podIri, webId]);
  // Recovered entries are replayed by the same reconnect cycle: no extra timer and
  // no independent discovery. A changed token only asks that cycle to run now.
  useEffect(() => {
    if (!pendingReplayToken) return;
    retry.current?.();
  }, [pendingReplayToken]);

  const executionChoices = devices.flatMap(device => device.workspaces
    .filter(choice => !handoff || device.deviceId !== handoff.targetDeviceId || choice.runner !== handoff.projection.runner).map(choice => ({
    device, choice, key: JSON.stringify([device.deviceId, device.pairing, choice.runner, choice.workspace]),
  })));
  const selected = executionChoices.find(candidate => candidate.key === choiceId);
  const sourceRun = continuing ?? handoff;
  const sourceAvailable = continuing && reachableDevices.some(device => canContinueRun(device, continuing));
  const nativeHistory = (run: RunContinuation) => {
    const localTarget = !run.pairing && /^acp:[a-z][a-z0-9-]*$/u.test(run.projection.runner) &&
      reachableDevices.some(device => !device.pairing && device.deviceId === run.targetDeviceId &&
        device.workspaces.some(choice => choice.runner === run.projection.runner &&
          choice.workspace === run.projection.workspace));
    if (!localTarget) return null;
    return <NativeRunHistory
      key={JSON.stringify([webId, podIri, run.runId, run.projection.runner, run.targetDeviceId,
        run.projection.workspace, runtime.webId, runtime.currentPod?.webId, runtime.currentPod?.podUrl])}
      runtime={runtime} webId={webId} podIri={podIri} runId={run.runId} />;
  };
  // The device already proved the exact owner/Pod and grant for this runner, so
  // any advertised schedule-capable choice (Pi or ACP) may create a Task there.
  // A local choice creates on this origin; a paired one on its confirmed route.
  const canSchedule = !continuing && !handoff && selected?.device.acceptsManagedSchedules === true;
  const stage = async (event: FormEvent) => {
    event.preventDefault();
    const outbox = queue.current;
    const target = continuing
      ? { deviceId: continuing.targetDeviceId, choice: continuing.projection, pairing: continuing.pairing }
      : selected && { deviceId: selected.device.deviceId, choice: selected.choice, pairing: selected.device.pairing };
    if (busy || !outbox || !target || !body.trim() || (handoff && !handoffSummary.trim())) return;
    setBusy(true);
    setError('');
    setSavedSchedule(false);
    setHostedStarted(false);
    try {
      if (schedule === 'once' && !continuing && !handoff && selected?.device.hosting === 'cloud') {
        const start = startHosted.current;
        if (!start) throw new Error('Hosted session start is unavailable');
        await start(selected.device, selected.choice.workspace, body);
        setHostedStarted(true);
        setBody('');
        return;
      }
      if (schedule !== 'once') {
        const create = createSchedule.current;
        if (!canSchedule || !create || !selected) throw new Error('Device task creation is unavailable');
        const { device, choice } = selected;
        const [hour, minute] = scheduleTime.split(':').map(Number);
        await create(device, {
          prompt: body, kind: schedule, deviceId: device.deviceId, workspace: choice.workspace, runner: choice.runner,
          ...(schedule === 'interval' && { intervalSeconds: intervalMinutes * 60 }),
          ...(schedule === 'cron' && { cron: `${minute} ${hour} * * *` }),
          ...(schedule === 'event' && { eventName: eventName.trim() }),
        });
        setSavedSchedule(true);
        setBody('');
        onScheduleCreated?.();
        return;
      }
      const dispatch = createDispatch(target.deviceId, target.choice, podIri, continuing);
      const input = handoff ? handoffInput(body, handoffSummary, handoffLinks, podIri) : body;
      if (input === undefined) {
        setError('只可选择当前 Pod 内的交付物链接，每行一个。');
        return;
      }
      if (new TextEncoder().encode(JSON.stringify({ ...dispatch, body: input })).byteLength > 64 * 1024) {
        setError('任务内容超过 64 KiB，请缩短后重试。');
        return;
      }
      await outbox.stage(dispatch, input, { pairing: target.pairing, locateDevice: continuing?.locateDevice });
      setBody('');
      setContinuing(undefined);
      setHandoff(undefined);
      setHandoffSummary('');
      setHandoffLinks('');
      setRuns(await outbox.statuses());
      retry.current?.();
    } catch {
      setError(schedule !== 'once'
        ? '未收到任务创建确认，请先查看任务列表。'
        : selected?.device.hosting === 'cloud'
          ? '云端会话未能开始，请稍后重试。'
          : '内容未确认保存，请检查浏览器存储后重试。');
    } finally { setBusy(false); }
  };

  const updatePairing = async (method: 'POST' | 'DELETE', id: string) => {
    const change = changePairing.current;
    if (pairingBusy || !change) return;
    setPairingBusy(true);
    setError('');
    try {
      await change(method, id);
      if (method === 'POST') setPairDeviceId('');
    } catch {
      setError('无法更新配对。请检查设备注册状态后重试。');
    } finally { setPairingBusy(false); }
  };

  if (!devices.length && !unavailableDevice && !pairings?.pairings.length && !pairings?.candidates.length && !runs.length &&
    !error && !open) return null;
  const awaiting = runs.filter(run => !run.accepted).length;
  return <>
    <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
      {awaiting ? `待送达 ${awaiting}` : '发送到执行设备'}
    </Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[85vh] overflow-auto">
        <DialogHeader><DialogTitle>发送到执行设备</DialogTitle></DialogHeader>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {savedSchedule && <p role="status">定时或事件任务已创建</p>}
        {hostedStarted && <p role="status">已在云端开始会话，内容保存在你的 Pod 中</p>}
        {unavailableDevice && <p className="text-sm text-muted-foreground" data-executor-reason={unavailableDevice.reason}>
          {unavailableDevice.hosting === 'cloud' ? '云端执行' : `执行设备 ${unavailableDevice.deviceId}`}：{formatExecutorReason(unavailableDevice.reason)}
        </p>}
        {pairings && <div className="space-y-2">
          {pairings.candidates.length > 0 && <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
            event.preventDefault();
            void updatePairing('POST', pairDeviceId);
          }}>
            <label>已注册设备
              <NativeSelect className="block" value={pairDeviceId} required onChange={event => setPairDeviceId(event.target.value)}>
                <option value="">选择设备</option>
                {pairings.candidates.map(candidate => <option key={candidate.deviceId} value={candidate.deviceId}>
                  {candidate.label ?? candidate.deviceId}
                </option>)}
              </NativeSelect>
            </label>
            <Button type="submit" variant="outline" disabled={pairingBusy || !pairDeviceId}>请求配对</Button>
          </form>}
          {pairings.pairings.length > 0 && <ul className="space-y-1 text-sm" aria-label="设备配对">
            {pairings.pairings.map(pair => <li key={pair.id} className="flex flex-wrap items-center gap-2">
              {pair.label ?? pair.deviceId} · {pair.needsRepair ? '需重新配对' : pair.route ? '已配对' : '待设备确认'}
              <Button type="button" variant="ghost" size="sm" disabled={pairingBusy}
                onClick={() => void updatePairing('DELETE', pair.id)}>解除配对</Button>
            </li>)}
          </ul>}
        </div>}
        {(executionChoices.length > 0 || continuing || handoff) && <form className="space-y-3" onSubmit={event => void stage(event)}>
          {devices.length === 1 && <p className="text-xs text-muted-foreground">
            {devices[0].hosting === 'cloud' ? '执行位置：云端' : `执行设备 ${devices[0].deviceId}`}
          </p>}
          {continuing ? <div className="flex items-center gap-2">
            <span>在 {continuing.targetDeviceId} 继续 {continuing.projection.runner === 'pi:pi' ? 'Pi' : 'ACP'} 会话</span>
            {!sourceAvailable && <span className="text-sm text-muted-foreground">等待原设备</span>}
            <Button type="button" variant="ghost" onClick={() => setContinuing(undefined)}>取消续作</Button>
            <Button type="button" variant="outline" onClick={() => {
              setHandoff(continuing);
              setContinuing(undefined);
              setChoiceId('');
              setHandoffSummary('');
              setHandoffLinks('');
            }}>选择新设备或执行器</Button>
          </div> : <label className="block">工作区和执行器
            <NativeSelect value={choiceId} onChange={event => { setChoiceId(event.target.value); setSchedule('once'); }} required>
              <option value="">选择已授权的工作区</option>
              {executionChoices.map(({ device, choice, key }) => <option key={key} value={key}>
                {device.hosting === 'cloud' ? '云端 · ' : (devices.length > 1 || device.pairing) && `${device.deviceId} · `}
                {choice.workspace} · {choice.label}
              </option>)}
            </NativeSelect>
          </label>}
          {!continuing && !handoff && selected?.device.hosting === 'cloud' &&
            <p className="text-xs text-muted-foreground">会话内容保存在你的 Pod 中。</p>}
          {handoff && <>
            <label className="block">交接摘要
              <Textarea required placeholder="已完成事项、待处理事项和你选择的上下文"
                value={handoffSummary} onChange={event => setHandoffSummary(event.target.value)} />
            </label>
            <label className="block">Pod 交付物链接
              <Textarea placeholder="每行一个链接" value={handoffLinks} onChange={event => setHandoffLinks(event.target.value)} />
            </label>
            <Button type="button" variant="ghost" onClick={() => {
              setContinuing(handoff);
              setHandoff(undefined);
              setHandoffSummary('');
              setHandoffLinks('');
            }}>返回原会话</Button>
          </>}
          {sourceRun && <RunHandoffReports key={JSON.stringify([webId, podIri, sourceRun.runId])}
            runtime={runtime} webId={webId} podIri={podIri} runId={sourceRun.runId}
            summary={handoff ? handoffSummary : undefined} onSelect={handoff ? report => setHandoffSummary(report.summary) : undefined}
            onSelectArtifact={handoff ? uri => setHandoffLinks(previous => {
              const links = previous.split(/\r?\n/u).map(link => link.trim()).filter(Boolean);
              return [...new Set([...links, uri])].join('\n');
            }) : undefined} />}
          {sourceRun && nativeHistory(sourceRun)}
          {canSchedule && <>
            <label className="block">触发方式
              <NativeSelect value={schedule} onChange={event => setSchedule(event.target.value as typeof schedule)}>
                <option value="once">运行一次</option>
                <option value="interval">固定间隔</option>
                <option value="cron">每天</option>
                <option value="event">收到事件时</option>
              </NativeSelect>
            </label>
            {schedule === 'interval' && <label className="block">间隔分钟
              <Input required type="number" min={1} value={intervalMinutes} onChange={event => setIntervalMinutes(Number(event.target.value))} />
            </label>}
            {schedule === 'cron' && <label className="block">设备本地时间
              <Input required type="time" value={scheduleTime} onChange={event => setScheduleTime(event.target.value)} />
            </label>}
            {schedule === 'event' && <label className="block">事件名称
              <Input required value={eventName} onChange={event => setEventName(event.target.value)} />
            </label>}
          </>}
          <label className="block">任务内容<Textarea required value={body} onChange={event => setBody(event.target.value)} /></label>
          <Button type="submit" disabled={busy || !body.trim() || (!selected && !continuing) ||
            (schedule !== 'once' && !canSchedule) || Boolean(handoff && !handoffSummary.trim())}>
            {handoff ? '新开会话' : schedule !== 'once' && canSchedule ? '创建任务' : '发送'}
          </Button>
        </form>}
        {runs.length > 0 && <ul className="space-y-2 text-sm" aria-label="浏览器送达记录">
          {runs.slice(0, 20).map(run => {
            const restorable = run.accepted && (run.projection.runner === 'pi:pi' || devices.some(device => canContinueRun(device, run)));
            return <li key={run.requestId}>
              {run.accepted ? '设备已接收' : '待送达'} · {run.podRecorded ? 'Pod 已有记录' : 'Pod 待同步'}
              {restorable && <>
                <Button type="button" variant="ghost" size="sm"
                  onClick={() => { setContinuing(run); setHandoff(undefined); setSchedule('once'); }}>继续此会话</Button>
                <a className="text-sm underline" href={`/tasks?${new URLSearchParams({ continue: run.runId })}`}>续作链接</a>
              </>}
              {run.accepted && !restorable && sourceRun?.runId !== run.runId && nativeHistory(run)}
              <div className="break-all text-xs text-muted-foreground">{run.runId}</div>
            </li>;
          })}
        </ul>}
        {awaiting > 0 && <Button type="button" variant="outline" onClick={() => retry.current?.()}>重试送达</Button>}
      </DialogContent>
    </Dialog>
  </>;
}
