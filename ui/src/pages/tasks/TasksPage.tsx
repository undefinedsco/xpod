import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { runResource } from '@undefineds.co/models';
import {
  TasksPanel, createTaskRunInvocationStore, createTasksClient,
  type AcceptedBoundTaskRun, type BoundTaskRunOutcome, type BoundTaskRunRequest, type PendingBoundTaskRun,
  type TaskRunInvocationStorage, type TaskSummary,
} from '@undefineds.co/tasks';
import '@undefineds.co/tasks/style.css';
import { useXpodSolidRuntime } from '../../solid/useXpodSolidRuntime';
import { ApprovalCard, ShellDecisionFeedback, ShellHeaderControls } from '../../shell/ShellHeaderControls';
import { useShellState } from '../../shell/useShellState';
import { selectRunApproval } from './select-run-approval';
import { DeviceRunComposer } from './DeviceRunComposer';
import { NativeRunHistory } from './NativeRunHistory';
import {
  ASSIGNED_DEVICE_UNREACHABLE, BoundRunAwaitingAcceptance, BoundRunTemporarilyUnavailable, classifyBoundRunRoute,
  discoverPairedRunDevices, dispatchBoundTaskRunRequest, manualRunPendingMetadata, parseApprovedRunDevice,
  publishPendingRunProjection, replayablePendingTask, withScopedTimeout, type BoundRunRoute, type BoundRunScope,
} from './paired-run-devices';
import { RunToolRecovery } from './RunToolRecovery';
import { createTaskDeviceBindingActions } from './task-device-binding';

// Resolve the browser store per operation, not while constructing the store: a
// blocked `window.localStorage` getter must not disable the whole Task page.
const browserInvocationStorage: TaskRunInvocationStorage = {
  getItem: key => window.localStorage.getItem(key),
  setItem: (key: string, value: string) => window.localStorage.setItem(key, value),
  removeItem: key => window.localStorage.removeItem(key),
  // Enumeration is optional and lazy. A host without it keeps the old contract.
  keys: () => {
    const storage = window.localStorage;
    return Array.from({ length: storage.length }, (_value, index) => storage.key(index))
      .filter((key): key is string => key !== null);
  },
};

interface BoundRunDiscovery {
  devices: Awaited<ReturnType<typeof discoverPairedRunDevices>>['devices'];
  routeResults: NonNullable<Awaited<ReturnType<typeof discoverPairedRunDevices>>['routeResults']>;
  pairs: Awaited<ReturnType<typeof discoverPairedRunDevices>>['pairs'];
}

const pendingRunKey = (entry: PendingBoundTaskRun) =>
  JSON.stringify([entry.taskId, entry.deviceId, entry.invocation.requestId, entry.invocation.requestedAt]);
/** Exact in-flight ownership key: another scope or action never joins this one. */
const boundRunKey = (scope: BoundRunScope, request: BoundTaskRunRequest) =>
  JSON.stringify([
    scope.webId, scope.podIri, request.task.id, request.task.deviceId,
    request.invocation.requestId, request.invocation.requestedAt,
  ]);
/** Add only new identities; an existing entry is never duplicated or replaced. */
function mergeCandidateRuns(current: readonly PendingBoundTaskRun[], incoming: readonly PendingBoundTaskRun[]): PendingBoundTaskRun[] {
  const merged = new Map(current.map(entry => [pendingRunKey(entry), entry]));
  for (const entry of incoming) if (!merged.has(pendingRunKey(entry))) merged.set(pendingRunKey(entry), entry);
  return [...merged.values()];
}

export default function TasksPage() {
  const runtime = useXpodSolidRuntime();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const shell = useShellState();
  const [taskRevision, setTaskRevision] = useState(0);
  // Persisted identities are rediscovery candidates, not presentation state: they
  // keep the reconnect cycle alive without claiming any Run is 待送达. Only a
  // current classification/transient result may surface a visible marker.
  const [candidateRuns, setCandidateRuns] = useState<PendingBoundTaskRun[]>([]);
  const [visiblePendingRuns, setVisiblePendingRuns] = useState<PendingBoundTaskRun[]>([]);
  const [acceptedRun, setAcceptedRun] = useState<AcceptedBoundTaskRun>();
  const [pendingReplayToken, setPendingReplayToken] = useState(0);
  const client = useMemo(() => {
    const tasks = createTasksClient({ fetch: runtime.fetch, baseUrl: window.location.origin });
    return { ...tasks, stop: async (id: string) => {
      const result = await tasks.stop(id);
      window.dispatchEvent(new Event('xpod:pod-changed'));
      return result;
    } };
  }, [runtime.fetch]);
  const requestedApprovalId = params.get('approval');
  const podIri = runtime.currentPod?.podUrl;
  // Live session/Pod snapshot for asynchronous selection. A completed discovery
  // or POST from a previous WebID/Pod scope must not commit into this one, so
  // every await re-reads this ref instead of the render-time closure.
  const scopeRef = useRef<BoundRunScope | undefined>({ webId: runtime.webId ?? '', podIri: podIri ?? '' });
  const runtimeRef = useRef(runtime);
  useLayoutEffect(() => {
    scopeRef.current = runtime.webId && podIri ? { webId: runtime.webId, podIri } : undefined;
    runtimeRef.current = runtime;
  }, [runtime, runtime.webId, podIri]);
  const taskDeviceBinding = useMemo(() => createTaskDeviceBindingActions({
    current: () => {
      const scope = scopeRef.current;
      return scope?.webId && scope.podIri
        ? { ...scope, origin: window.location.origin, fetch: runtimeRef.current.fetch }
        : undefined;
    },
  }), []);
  const publications = useRef(new Set<AbortController>());
  // One durable, scope-bound identity store. It is shared by the click path and
  // the reconnect replay so both send the exact same invocation.
  const runInvocationStore = useMemo(() => {
    if (!runtime.webId || !podIri) return undefined;
    return createTaskRunInvocationStore({ webId: runtime.webId, podIri, storage: browserInvocationStorage });
  }, [runtime.webId, podIri]);
  // Successful notices are suppressed for the lifetime of this exact scope; a
  // failed one is retried by the next reconnect.
  const publishedPending = useRef(new Set<string>());
  // Identities this scope actually saw saved. Only an identity that a listing
  // proved before and no longer contains was removed by a receipt; an identity
  // that was never listed is simply not persisted yet and keeps its marker.
  const knownSaved = useRef(new Set<string>());
  // One in-flight operation per exact scope+task+device+invocation. Overlapping
  // calls share its result instead of chaining a second discovery or POST; a
  // different action keeps its own controller, so cancellation and errors stay
  // exact. The owner below is the only writer of this map.
  const inFlightDispatch = useRef(new Map<string, {
    promise: Promise<BoundTaskRunOutcome>;
    controller: AbortController;
  }>());
  const acceptedToken = useRef(0);

  useEffect(() => {
    const active = publications.current;
    const dispatches = inFlightDispatch.current;
    return () => {
      for (const controller of active) controller.abort();
      active.clear();
      for (const { controller } of dispatches.values()) controller.abort();
      dispatches.clear();
    };
  }, [runtime.webId, podIri]);
  useEffect(() => {
    // A different WebID/Pod is a different outbox scope: no notice, notice
    // suppression, visible marker, acceptance or in-flight identity may leak
    // across it. Persisted identities for the new scope are candidates only.
    publishedPending.current.clear();
    knownSaved.current.clear();
    inFlightDispatch.current.clear();
    setCandidateRuns([]);
    setVisiblePendingRuns([]);
    setAcceptedRun(undefined);
  }, [runtime.webId, podIri]);

  const currentScope = (): BoundRunScope | undefined => {
    const scope = scopeRef.current;
    return scope?.webId && scope.podIri ? scope : undefined;
  };
  const assertCurrentScope = (scope: BoundRunScope, signal: AbortSignal) => {
    const current = currentScope();
    if (!current || current.webId !== scope.webId || current.podIri !== scope.podIri) {
      throw new Error('登录或 Pod 已改变，请重新运行这个任务。');
    }
    signal.throwIfAborted();
  };
  const currentScopeMatches = (scope: BoundRunScope) => {
    const current = currentScope();
    return Boolean(current && current.webId === scope.webId && current.podIri === scope.podIri);
  };
  const publishPending = (
    task: Pick<TaskSummary, 'id' | 'deviceId'>,
    invocation: BoundTaskRunRequest['invocation'],
    scope: BoundRunScope,
  ): Promise<void> => {
    const key = JSON.stringify([scope.webId, scope.podIri, task.id, task.deviceId, invocation.requestId, invocation.requestedAt]);
    if (publishedPending.current.has(key)) return Promise.resolve();
    const controller = new AbortController();
    publications.current.add(controller);
    const signal = withScopedTimeout(controller.signal, 8_000);
    return publishPendingRunProjection({
      runtime: runtimeRef.current, origin: window.location.origin, podIri: scope.podIri,
      body: manualRunPendingMetadata(task, invocation), signal,
      assertCurrent: () => assertCurrentScope(scope, signal),
    }).then(() => { publishedPending.current.add(key); }, error => {
      // A projection is a notice, never delivery: a failed publication leaves the
      // identity saved and is simply retried by the next reconnect.
      throw error;
    }).finally(() => { publications.current.delete(controller); });
  };
  const recordAccepted = (task: TaskSummary, run: AcceptedBoundTaskRun['run'], invocation: BoundTaskRunRequest['invocation'], deviceId: string) => {
    // Acknowledgement is best-effort and idempotent: a store that cannot clear
    // the record keeps it, and the same Run is still reported accepted.
    try { runInvocationStore?.acknowledge?.(task.id, deviceId, invocation); } catch { /* Retain the entry. */ }
    setCandidateRuns(current => current.filter(entry => entry.taskId !== task.id || entry.deviceId !== deviceId));
    setVisiblePendingRuns(current => current.filter(entry => entry.taskId !== task.id || entry.deviceId !== deviceId));
    acceptedToken.current += 1;
    setAcceptedRun({ task, run, token: acceptedToken.current });
    // Only this Task's Run changed. The selection is kept, and no shell/approval
    // projection is pulled: this notice is the authoritative acceptance itself.
  };

  /**
   * The one in-flight owner shared by the click and the reconnect replay.
   *
   * It resolves the exact current scope, reserves one promise per exact
   * scope+task+device+invocation, and owns that operation's single
   * scope-cancelled controller and timeout. A concurrent call for the same key
   * joins the reserved promise instead of running a second discovery or POST, and
   * only the call that reserved the operation runs the supplied discovery. The
   * entry is removed in `finally` only while it is still this exact promise, so a
   * later operation can never have its entry deleted by an earlier one.
   */
  const ownBoundRun = (
    request: BoundTaskRunRequest,
    discover: (scope: BoundRunScope, signal: AbortSignal) => Promise<BoundRunDiscovery>,
    expectedScope?: BoundRunScope,
  ): Promise<BoundTaskRunOutcome> => {
    const scope = currentScope();
    if (!scope) return Promise.reject(new Error(ASSIGNED_DEVICE_UNREACHABLE));
    if (expectedScope && (scope.webId !== expectedScope.webId || scope.podIri !== expectedScope.podIri)) {
      return Promise.reject(new Error('登录或 Pod 已改变，请重新运行这个任务。'));
    }
    const key = boundRunKey(scope, request);
    const running = inFlightDispatch.current.get(key);
    if (running) return running.promise;
    const controller = new AbortController();
    const signal = withScopedTimeout(controller.signal, 20_000);
    // Defer the body one microtask: the operation is reserved before any
    // synchronous failure could settle it, so `finally` never runs against an
    // entry this call has not installed yet.
    const promise = Promise.resolve().then(async (): Promise<BoundTaskRunOutcome> => {
      try {
        assertCurrentScope(scope, signal);
        const found = await discover(scope, signal);
        assertCurrentScope(scope, signal);
        return await executeBoundRun(request, found, scope, signal);
      } catch (error) {
        // A pending outcome is returned above, never mapped to a failure.
        // Everything else keeps the previous actionable message; the identity
        // survives because the Panel only acknowledges a confirmed receipt.
        if (error instanceof Error && /[\u4e00-\u9fff]/u.test(error.message)) throw error;
        throw new Error(ASSIGNED_DEVICE_UNREACHABLE);
      } finally {
        controller.abort();
        if (inFlightDispatch.current.get(key)?.promise === promise) inFlightDispatch.current.delete(key);
        // Reflect exactly what remains saved, including a lost response or an
        // invalid receipt that never surfaced a pending notice. This read is
        // bound to the scope that reserved the operation: a late settlement from
        // a previous WebID/Pod must not write into the current one.
        if (currentScopeMatches(scope)) syncCandidatesFromStore();
      }
    });
    inFlightDispatch.current.set(key, { promise, controller });
    return promise;
  };

  /**
   * The one dispatch implementation below the in-flight owner.
   *
   * The caller passes the discovery it just completed and the operation's own
   * signal; no route is guessed here. Only an actually known temporary/unsettled
   * outcome projects and shows 待送达: offline discovery, a temporary device
   * response, or a validated receipt that explicitly remains pending. A
   * receiver-accepted write never projects, and route/receipt failures never do
   * either — the sender keeps its queue identity and republishes from its own
   * state on the next reconnect.
   */
  const executeBoundRun = async (
    request: BoundTaskRunRequest,
    found: BoundRunDiscovery,
    scope: BoundRunScope,
    signal: AbortSignal,
  ): Promise<BoundTaskRunOutcome> => {
    const { task, invocation } = request;
    const assertCurrent = () => assertCurrentScope(scope, signal);
    const route: BoundRunRoute = classifyBoundRunRoute(found, {
      deviceId: task.deviceId, runner: task.runner, localOrigin: window.location.origin,
    });
    if (route.state === 'unproven') {
      // Inability to prove one exact route is never a pending notice, and never
      // a POST to a guessed destination. A marker left by an earlier transient
      // outcome must not outlive this refusal.
      clearVisiblePending(task, invocation, scope);
      throw new Error(ASSIGNED_DEVICE_UNREACHABLE);
    }
    if (route.state === 'temporarily-unavailable') {
      // Offline discovery is an actually known temporary outcome: retain the
      // exact identity, publish the notice, and show the marker.
      await publishPending(task, invocation, scope).catch(() => undefined);
      assertCurrent();
      return parkPending(task, invocation, scope);
    }
    let receipt: BoundTaskRunOutcome;
    try {
      receipt = await dispatchBoundTaskRunRequest({
        route, task, invocation, runtime: runtimeRef.current, scope, assertCurrent, signal,
      });
    } catch (error) {
      if (error instanceof BoundRunTemporarilyUnavailable || error instanceof BoundRunAwaitingAcceptance) {
        // A temporary device response, or a validated receipt that explicitly
        // remains pending, is the only unsettled response that parks the Run.
        await publishPending(task, invocation, scope).catch(() => undefined);
        assertCurrent();
        return parkPending(task, invocation, scope);
      }
      // A correct route/receipt refusal is a real failure: no notice, no marker.
      // The queue identity stays saved for the retry that will deduplicate.
      clearVisiblePending(task, invocation, scope);
      throw error;
    }
    assertCurrent();
    recordAccepted(receipt.task, receipt.run, invocation, task.deviceId);
    return receipt;
  };

  /**
   * Record one actually known temporary/unsettled outcome: the exact identity
   * stays saved, the marker becomes visible, and the host count keeps the
   * reconnect cycle alive.
   */
  const parkPending = (
    task: BoundTaskRunRequest['task'],
    invocation: BoundTaskRunRequest['invocation'],
    scope: BoundRunScope,
  ): BoundTaskRunOutcome => {
    if (currentScopeMatches(scope)) {
      const entry: PendingBoundTaskRun = { taskId: task.id, deviceId: task.deviceId, invocation };
      setCandidateRuns(current => mergeCandidateRuns(current, [entry]));
      setVisiblePendingRuns(current => mergeCandidateRuns(current, [entry]));
    }
    return { status: 'pending' as const };
  };
  /**
   * A route/receipt failure clears any visible marker for this exact identity, so
   * an earlier transient result cannot outlive the refusal that replaced it.
   */
  const clearVisiblePending = (
    task: BoundTaskRunRequest['task'],
    invocation: BoundTaskRunRequest['invocation'],
    scope: BoundRunScope,
  ) => {
    if (!currentScopeMatches(scope)) return;
    setVisiblePendingRuns(current => current.filter(entry => entry.taskId !== task.id ||
      entry.deviceId !== task.deviceId || entry.invocation.requestId !== invocation.requestId ||
      entry.invocation.requestedAt !== invocation.requestedAt));
  };

  /**
   * Click path. The shared owner reserves the exact operation, so overlapping
   * clicks for the same scope/task/device/invocation share this one discovery and
   * its one POST; a different action keeps its own run. Discovery is supplied as
   * the operation itself: it finds the approved route for this exact device only.
   */
  const runBoundTask = ({ task, invocation }: BoundTaskRunRequest): Promise<BoundTaskRunOutcome> =>
    ownBoundRun({ task, invocation }, async (scope, signal) => {
      const found = await discoverPairedRunDevices({
        origin: window.location.origin, podIri: scope.podIri, fetch: runtimeRef.current.fetch,
        signal, remembered: [], parseDevice: parseApprovedRunDevice, targetDeviceId: task.deviceId,
      });
      return { devices: found.devices, routeResults: found.routeResults ?? [], pairs: found.pairs };
    });

  const pendingFromStore = (): PendingBoundTaskRun[] => {
    try { return runInvocationStore?.listPending?.() ?? []; } catch { return []; }
  };
  // Identities this scope actually saw saved. Only an identity that a listing
  // proved before and no longer contains was removed by a receipt; an identity
  // that was never listed is simply not persisted yet and keeps its marker.
  // The durable store is the source of truth for reconnect candidates: a lost
  // response or invalid receipt leaves an entry there even though nothing is
  // shown, and that entry is what keeps the existing reconnect cycle live.
  // Candidates never become visible markers here.
  const syncCandidatesFromStore = () => {
    const stored = pendingFromStore();
    const storedKeys = new Set(stored.map(pendingRunKey));
    const removedKeys = new Set([...knownSaved.current].filter(key => !storedKeys.has(key)));
    knownSaved.current = storedKeys;
    setCandidateRuns(stored);
    if (removedKeys.size) {
      setVisiblePendingRuns(current => current.filter(entry => !removedKeys.has(pendingRunKey(entry))));
    }
    return stored;
  };

  // Recover the persisted outbox on (re)mount before any user action, even when
  // the Task is not selected. Candidates only: nothing is shown as 待送达 until a
  // current classification or transient result proves it. Listing is lazy and
  // failure-tolerant, so a host that blocks storage still loads the page.
  useEffect(() => {
    const recovered = syncCandidatesFromStore();
    if (!recovered.length) return;
    setPendingReplayToken(token => token + 1);
  }, [runInvocationStore]);

  /**
   * Reconnect replay. It runs from the composer's existing discovery cycle with
   * the devices that cycle already verified, and re-reads the exact current
   * authenticated Task list before anything is sent. A Task that is gone, ended,
   * rebound another device, or no longer advertises the exact runner has its
   * now-denied binding cleared from the visible status. A conclusively offline
   * device keeps its identity and publishes the bodyless notice instead of a
   * second click.
   */
  const replayPendingBoundRuns = async (found: BoundRunDiscovery): Promise<void> => {
    const scope = currentScope();
    const store = runInvocationStore;
    if (!scope || !store) return;
    const pending = syncCandidatesFromStore();
    if (!pending.length) return;
    const tasks = (await client.list()).tasks;
    const current = currentScope();
    if (!current || current.webId !== scope.webId || current.podIri !== scope.podIri) return;
    // A current successful classification may show the marker only for entries
    // this cycle can still prove: existing, still bound to this device/runner and
    // runnable. Everything else loses its visible status here.
    const replayable = new Map<string, TaskSummary>();
    for (const entry of pending) {
      const task = replayablePendingTask(tasks, entry);
      if (task?.runner) replayable.set(pendingRunKey(entry), task);
    }
    setVisiblePendingRuns(currentVisible => currentVisible.filter(entry => {
      const task = replayable.get(pendingRunKey(entry));
      return Boolean(task && task.deviceId === entry.deviceId);
    }));
    for (const entry of pending) {
      const task = replayable.get(pendingRunKey(entry));
      // A bound Task whose runner/device no longer matches is never posted and
      // loses its visible marker; the saved identity stays a rediscovery
      // candidate so the sender queue keeps its own state untouched.
      if (!task?.runner) continue;
      const request: BoundTaskRunRequest = {
        task: { id: task.id, ...(task.iri && { iri: task.iri }), deviceId: task.deviceId!, runner: task.runner },
        invocation: entry.invocation,
      };
      // A matching receipt may have already removed this saved identity while
      // the snapshot was in flight; never resend it then. Reading the listing
      // only inspects saved state and never creates a fresh identity.
      const stillSaved = pendingFromStore().some(candidate => pendingRunKey(candidate) === pendingRunKey(entry));
      if (!stillSaved) continue;
      // The same owner as the click: the current Task and saved identity were
      // just verified against `scope`, so this operation supplies the catalogue
      // it already discovered instead of re-discovering, and shares any exact-key
      // promise that a click for this same invocation may still own.
      try {
        await ownBoundRun(request, async () => found, scope);
      } catch {
        // Keep the exact entry for the next reconnect. Nothing was acknowledged.
      }
    }
  };

  const continuationRunId = params.get('continue') ?? undefined;
  return <TasksPanel key={`${runtime.webId}:${runtime.currentPod?.podUrl}:${taskRevision}`} client={client} webId={runtime.webId!}
    workspace={runtime.currentPod!.podUrl} selectedTaskId={params.get('task') ?? undefined} selectedRunId={params.get('run') ?? undefined}
    runInvocationStore={runInvocationStore} runBoundTask={runBoundTask} taskDeviceBinding={taskDeviceBinding}
    pendingBoundTaskRuns={visiblePendingRuns} acceptedBoundTaskRun={acceptedRun}
    onPendingBoundTaskRun={entry => {
      setVisiblePendingRuns(current => mergeCandidateRuns(current, [entry]));
    }}
    onOpenConnections={() => navigate('/ai-connections')} headerActions={<>
      {runtime.webId && podIri && <DeviceRunComposer key={JSON.stringify([runtime.webId, podIri, continuationRunId])} runtime={runtime} webId={runtime.webId} podIri={podIri}
        continuationRunId={continuationRunId}
        pendingBoundRunCount={candidateRuns.length}
        pendingReplayToken={pendingReplayToken}
        onReplayPendingBoundRuns={replayPendingBoundRuns}
        onScheduleCreated={() => setTaskRevision(revision => revision + 1)} />}
      <ShellHeaderControls />
    </>}
    renderRunHistory={run => runtime.webId && podIri
      ? <NativeRunHistory key={run.id} runtime={runtime} webId={runtime.webId} podIri={podIri} runId={run.id} />
      : null}
    renderApproval={(run) => {
      const canonicalRunId = runtime.currentPod!.database.resolveRowIri(runResource, { id: run.id });
      const request = selectRunApproval(shell.snapshot.attention, { ...run, id: canonicalRunId }, requestedApprovalId);
      const recovery = shell.snapshot.attention.some(item => item.id === canonicalRunId && item.resumeApproval);
      const localRecovery = run.runner === 'pi:pi' && run.deliveryState === 'accepted';
      return <>
        {request && <ApprovalCard item={request} />}
        {localRecovery && <RunToolRecovery runtime={runtime} webId={runtime.webId!} podIri={runtime.currentPod!.podUrl}
          runId={run.id} onApplied={() => window.dispatchEvent(new Event('xpod:pod-changed'))} />}
        {!request && !recovery && !localRecovery && <p className="text-sm text-muted-foreground">这次运行在等你确认，暂未收到对应的申请。</p>}
        <ShellDecisionFeedback run={canonicalRunId} />
      </>;
    }} />;
}
