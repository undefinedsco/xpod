import { Button, Checkbox, InlineNotice, Input, NativeSelect, SearchInput, SegmentedControl, Textarea,
  formatExecutorAvailability, formatExecutorCapabilityCheck, formatExecutorReason, interactiveFocusClass } from '@undefineds.co/shared-ui';
import { TwoPaneLayout, WorkspaceDrawerContext, useWorkspaceLayout } from '@undefineds.co/extension-sdk/react';
import { useContext, useEffect, useRef, useState, type ReactNode, type FormEvent } from 'react';
import { createTaskRunInvocation, isMatchingTaskRunReceipt, type CreateTask, type TaskCapabilities, type TaskExecutors,
  type TaskRun, type TaskRunInvocation, type TaskRunInvocationStore, type TaskStep, type TaskSummary, type TasksClient,
  type TodoChanges } from './client';
import { TaskDeviceBinding, type TaskDeviceBindingActions } from './TaskDeviceBinding';
import { agendaTasks, groupTasks, isEnded, isMine, type TaskFilter } from './grouping';

/** Immutable binding a host re-checks before it may dispatch an explicit-device Run. */
export interface BoundTaskRunTarget {
  id: string;
  iri?: string;
  deviceId: string;
  runner: string;
}

export interface BoundTaskRunRequest {
  task: BoundTaskRunTarget;
  invocation: TaskRunInvocation;
}

/** The device accepted this exact Task and device and committed a usable Run. */
export interface BoundTaskRunReceipt {
  task: TaskSummary;
  run: TaskRun;
  status?: 'accepted';
}

/**
 * The host conclusively proved the bound device temporarily unavailable. The
 * invocation stays parked, so the same identity is retried and no fresh Run is
 * started. Anything the host could not prove stays a rejection instead.
 */
export interface BoundTaskRunPending {
  status: 'pending';
}

export type BoundTaskRunOutcome = BoundTaskRunReceipt | BoundTaskRunPending;

/** One recovered, not-yet-accepted manual Run for this exact Task and device. */
export interface PendingBoundTaskRun {
  taskId: string;
  deviceId: string;
  invocation: TaskRunInvocation;
}

/** A device-accepted Run merged into the current view without changing selection. */
export interface AcceptedBoundTaskRun {
  task: TaskSummary;
  run: TaskRun;
  /** Changes even for an identical repeat so the host notification is applied. */
  token: number;
}

export interface TasksPanelProps {
  client: TasksClient;
  webId: string;
  workspace: string;
  onOpenConnections?: () => void;
  selectedTaskId?: string;
  selectedRunId?: string;
  renderApproval?: (run: TaskRun) => ReactNode;
  renderRunHistory?: (run: TaskRun) => ReactNode;
  headerActions?: ReactNode;
  taskDeviceBinding?: TaskDeviceBindingActions;
  /** Stable host-owned identity store; explicit-device Runs reuse it across reloads. */
  runInvocationStore?: TaskRunInvocationStore;
  /**
   * Narrow transport hook for a Task explicitly bound to an execution device.
   * The host re-checks the session/Pod scope, discovers exactly one verified
   * device for `task.deviceId`, and posts `invocation` to that origin. Without
   * it, and for every unassigned Task, the Panel keeps the existing client.run.
   *
   * A `status: 'pending'` outcome means the host proved only a temporary device
   * failure; the invocation is retained and the Task shows 待送达. Every other
   * unresolved case must still reject.
   */
  runBoundTask?: (request: BoundTaskRunRequest) => Promise<BoundTaskRunOutcome>;
  /**
   * Recovered persisted outbox entries for this exact scope. The host replays
   * them itself (no second click) and reports acceptance here. Both the entries
   * and the acceptance notice are keyed to live state, never to the current
   * selection, so a remount can recover a Task that is not focused.
   */
  pendingBoundTaskRuns?: readonly PendingBoundTaskRun[];
  acceptedBoundTaskRun?: AcceptedBoundTaskRun;
  /**
   * Reports one just-parked invocation so the host keeps its own pending count
   * (and therefore its existing reconnect cycle) alive. The Panel already shows
   * 待送达 from the return value; this only informs the host.
   */
  onPendingBoundTaskRun?: (entry: PendingBoundTaskRun) => void;
}
const unavailable: TaskCapabilities = { createAi: false, resumeStep: false, handoff: false, approve: false };
const statusLabel: Record<string, string> = { open: '待办', active: '按计划运行', blocked: '已暂停', completed: '已完成', failed: '失败', cancelled: '已取消', running: '进行中', queued: '等待执行', waiting_input: '在等你', waiting_runner: '等待执行环境' };

const pendingRunKey = (entry: PendingBoundTaskRun) =>
  JSON.stringify([entry.taskId, entry.deviceId, entry.invocation.requestId, entry.invocation.requestedAt]);
function mergePendingRuns(current: readonly PendingBoundTaskRun[], incoming: readonly PendingBoundTaskRun[]): PendingBoundTaskRun[] {
  const merged = new Map(current.map(entry => [pendingRunKey(entry), entry]));
  for (const entry of incoming) if (!merged.has(pendingRunKey(entry))) merged.set(pendingRunKey(entry), entry);
  return [...merged.values()];
}
function withoutPending(list: readonly PendingBoundTaskRun[], taskId: string, deviceId: string): PendingBoundTaskRun[] {
  return list.filter(entry => entry.taskId !== taskId || entry.deviceId !== deviceId);
}
/** Whether two host-supplied views describe the same exact identities. */
function samePendingSet(left: readonly PendingBoundTaskRun[], right: readonly PendingBoundTaskRun[]): boolean {
  if (left.length !== right.length) return false;
  const keys = new Set(right.map(pendingRunKey));
  return left.every(entry => keys.has(pendingRunKey(entry)));
}
function isPendingOutcome(outcome: BoundTaskRunOutcome): outcome is BoundTaskRunPending {
  return outcome.status === 'pending' && !('run' in outcome);
}
/** The Task's persisted binding is dispatchable through the host, not client.run. */
function runInvocationsEnabled(task: TaskSummary, runBoundTask: TasksPanelProps['runBoundTask']) {
  return Boolean(task.deviceId && runBoundTask);
}
const ASSIGNED_RUN_INVOCATION_UNAVAILABLE = '无法读取或保存本次运行的请求标识，请稍后重试。';

function runStatusLabel(run: TaskRun) {
  return run.deliveryState === 'pending' ? '待送达' : statusLabel[run.status] ?? run.status;
}
const kindLabel: Record<string, string> = { cron: '定时', interval: '周期', event: '事件', once: '定时' };
const time = (seconds?: number) => seconds === undefined ? '未设置' : new Date(seconds * 1000).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const cronLabel = (cron?: string) => {
  const daily = /^(\d+) (\d+) \* \* \*$/.exec(cron ?? '');
  return daily ? `每天 ${daily[2].padStart(2, '0')}:${daily[1].padStart(2, '0')}` : '自定义计划';
};
const safeSource = (source?: string) => source && /^https?:\/\//.test(source) ? source : undefined;

/** Shared body only: hosts own rail, navigation, session and authenticated transport. */
export function TasksPanel({ client, webId, workspace, onOpenConnections, selectedTaskId, selectedRunId, renderApproval, renderRunHistory, headerActions, taskDeviceBinding, runInvocationStore, runBoundTask, pendingBoundTaskRuns, acceptedBoundTaskRun, onPendingBoundTaskRun }: TasksPanelProps) {
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [capabilities, setCapabilities] = useState(unavailable);
  const [execution, setExecution] = useState<TaskExecutors>();
  const [selected, setSelected] = useState<string>();
  const [filter, setFilter] = useState<TaskFilter>('all');
  const [view, setView] = useState<'list' | 'agenda'>('list');
  const [search, setSearch] = useState('');
  const [todo, setTodo] = useState('');
  const [expandedTodos, setExpandedTodos] = useState(false);
  const [allEnded, setAllEnded] = useState(false);
  const [creating, setCreating] = useState(false);
  const [runs, setRuns] = useState<TaskRun[]>([]);
  const [run, setRun] = useState<TaskRun>();
  const [linkedRun, setLinkedRun] = useState<TaskRun>();
  const [steps, setSteps] = useState<TaskStep[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pendingDeviceRuns = useRef(new Map<string, TaskRunInvocation>());
  // Host-reported markers are authoritative for this scope, not additive: a host
  // that removes an entry (accepted, denied or rebound) must stop showing it.
  const [hostPending, setHostPending] = useState<PendingBoundTaskRun[]>([]);
  // The click path may park one exact identity before the host reports it back.
  // This is only a bridge for the current action, never a durable cache.
  const [localPending, setLocalPending] = useState<PendingBoundTaskRun[]>([]);
  const [loading, setLoading] = useState(true);
  // The acceptance effect must read the live selection, not the one captured when
  // the notice was first observed.
  const selectedRef = useRef(selected);
  useEffect(() => { selectedRef.current = selected; }, [selected]);
  useEffect(() => {
    // A legacy host never passes this optional integration; only an actual array,
    // including an empty one, states the exact current visible set.
    if (!pendingBoundTaskRuns) return;
    setHostPending(current => samePendingSet(current, pendingBoundTaskRuns) ? current : [...pendingBoundTaskRuns]);
  }, [pendingBoundTaskRuns]);
  useEffect(() => {
    const accepted = acceptedBoundTaskRun;
    if (!accepted) return;
    const { task, run } = accepted;
    if (!isMatchingTaskRunReceipt(task.id, task.deviceId ?? '', { task, run })) return;
    // A projected Task carries its observed facts; keep the current selection and
    // any unrelated row/focus untouched. This only refreshes this one Task.
    setTasks(current => current.some(item => item.id === task.id)
      ? current.map(item => item.id === task.id ? task : item)
      : current);
    // Clear only the entry this receipt can actually accept: same Task, same
    // device, usable Run id (already proven above).
    setHostPending(current => withoutPending(current, task.id, task.deviceId ?? ''));
    setLocalPending(current => withoutPending(current, task.id, task.deviceId ?? ''));
    pendingDeviceRuns.current.delete(task.id);
    setRuns(current => {
      if (selectedRef.current !== task.id) return current;
      const without = current.filter(item => item.id !== run.id);
      return [run, ...without];
    });
    setRun(current => current && current.id === run.id ? run : current);
    setLinkedRun(current => current && current.id === run.id ? run : current);
    // A host re-read is not requested here: this notice is the authoritative
    // acceptance of one exact Run and must not pull approvals or remount the page.
  }, [acceptedBoundTaskRun]);
  // A marker is visible only from the host's current set or this action's own
  // transient result; it is never rebuilt from a stale union.
  const visiblePending = pendingBoundTaskRuns ? hostPending : mergePendingRuns(hostPending, localPending);
  const pendingFor = (task: TaskSummary): PendingBoundTaskRun | undefined => {
    if (!task.deviceId || !runInvocationsEnabled(task, runBoundTask)) return undefined;
    return visiblePending.find(entry => entry.taskId === task.id && entry.deviceId === task.deviceId);
  };
  const refresh = async () => {
    const result = await client.list(); setTasks(result.tasks); setCapabilities(result.capabilities); setExecution(result.execution);
  };
  useEffect(() => {
    pendingDeviceRuns.current.clear();
    let active = true; setLoading(true); setTasks([]); setCapabilities(unavailable); setExecution(undefined); setSelected(undefined); setLinkedRun(undefined); setError('');
    client.list().then(result => { if (active) { setTasks(result.tasks); setCapabilities(result.capabilities); setExecution(result.execution); } })
      .catch(error => { if (active) setError(String(error.message ?? error)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [client, webId]);
  useEffect(() => {
    let active = true; setRuns([]); setRun(undefined); setSteps([]);
    if (selected) client.runs(selected).then(result => { if (active) { setRuns(result.runs); if (linkedRun) setRun(result.runs.find(item => item.id === linkedRun.id) ?? linkedRun); } })
      .catch(error => { if (active) setError(String(error.message ?? error)); });
    return () => { active = false; };
  }, [client, selected, linkedRun]);
  useEffect(() => {
    let active = true; setSteps([]);
    if (run) client.steps(run.id).then(result => { if (active) setSteps(result.steps); })
      .catch(error => { if (active) setError(String(error.message ?? error)); });
    return () => { active = false; };
  }, [client, run?.id]);
  useEffect(() => {
    if (!selectedTaskId) return;
    const linked = tasks.find(item => item.id === selectedTaskId || item.iri === selectedTaskId);
    if (linked) { setSelected(linked.id); setCreating(false); }
  }, [selectedTaskId, tasks]);
  useEffect(() => {
    let active = true;
    if (selectedRunId) client.selection(selectedRunId).then(result => {
      if (active) { setSelected(result.taskId); setLinkedRun(result.run); setCreating(false); }
    }).catch(error => { if (active) setError(String(error.message ?? error)); });
    return () => { active = false; };
  }, [client, selectedRunId]);
  const perform = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true); setError('');
    try { await action(); await refresh(); }
    catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  };
  const runOnce = async (task: TaskSummary) => {
    const pending = pendingDeviceRuns.current;
    // An explicitly device-bound Task, including pi:pi, reuses one identity across
    // retries through the host store. Without a store, the in-view Map still covers
    // that Task and the old reusable ACP behavior. An unassigned legacy Task stays
    // on the plain client.run path.
    const reusable = Boolean(task.runner?.startsWith('acp:'));
    const deviceId = task.deviceId;
    const store = deviceId ? runInvocationStore : undefined;
    let invocation = store && deviceId ? store.getOrCreate(task.id, deviceId) : pending.get(task.id);
    if (!invocation && (deviceId || reusable)) {
      invocation = createTaskRunInvocation();
      pending.set(task.id, invocation);
    }
    // A Task bound to one execution device is never posted to this page origin just
    // because the device is missing or its origin differs. The host re-discovers the
    // exact device and pins the validated origin; a Task without a binding keeps the
    // existing client.run path for every host.
    const bound = runInvocationsEnabled(task, runBoundTask);
    if (bound && !task.runner) throw new Error('无法确认任务绑定的执行器，请稍后重试。');
    if (bound && !invocation) throw new Error(ASSIGNED_RUN_INVOCATION_UNAVAILABLE);
    const target = bound
      ? { task: { id: task.id, ...(task.iri && { iri: task.iri }), deviceId: deviceId!, runner: task.runner! }, invocation: invocation! }
      : undefined;
    const result = target
      ? await runBoundTask!(target)
      : invocation ? await client.run(task.id, invocation) : await client.run(task.id);
    if (target && isPendingOutcome(result)) {
      // Conclusive temporary failure: the exact saved identity is retained and this
      // Task alone shows 待送达. Nothing was accepted, so no Run is invented.
      const entry = { taskId: task.id, deviceId: deviceId!, invocation: target.invocation };
      setLocalPending(current => mergePendingRuns(current, [entry]));
      onPendingBoundTaskRun?.(entry);
      return;
    }
    const receipt = result as BoundTaskRunReceipt;
    if (store && deviceId && invocation) {
      // Only an actually confirmed Run is an acknowledgement. A 200 that is
      // scoped to another Task/device, or that lacks a Run id, must leave the
      // stored identity intact so a retry still deduplicates.
      const confirmed = isMatchingTaskRunReceipt(task.id, deviceId, receipt) &&
        receipt.run.deliveryState !== 'pending';
      if (!confirmed) throw new Error('运行回执未确认，请稍后重试。');
      store.acknowledge(task.id, deviceId, invocation);
    }
    // A refusal or acceptance both end this exact visible marker; the host's own
    // set decides whether a freshly parked identity is shown again.
    setLocalPending(current => withoutPending(current, task.id, deviceId ?? ''));
    if (pending.get(task.id) === invocation) pending.delete(task.id);
    setRun(receipt.run);
    setRuns((await client.runs(task.id)).runs);
  };
  const task = tasks.find(item => item.id === selected);
  // Resolve the focused task's observed executor once per render. The catalog only
  // describes `execution.deviceId`, so a task bound to another or unknown device
  // must not borrow these facts.
  const observed = observedTaskExecutor(task, execution);
  const matches = tasks.filter(item => `${item.title ?? ''} ${item.instruction}`.toLowerCase().includes(search.toLowerCase()));
  const groups = groupTasks(matches, webId, filter, Date.now() / 1000);
  const agenda = agendaTasks(matches.filter(item => filter === 'all' || (filter === 'mine' ? isMine(item, webId) : Boolean(item.assignedTo) && !isMine(item, webId))), webId, new Date());
  const pick = (item: TaskSummary) => { setSelected(item.id); setLinkedRun(undefined); setCreating(false); };
  const rows = (items: TaskSummary[]) => items.map(item => <div className={`task-row ${selected === item.id ? 'selected' : ''}`} key={item.id}>
    {isMine(item, webId) ? <Checkbox aria-label={`完成 ${item.title ?? item.instruction}`} checked={item.status === 'completed'} disabled={busy} onChange={event => void perform(() => client.update(item.id, { completed: event.target.checked }))} /> : <span aria-label={kindLabel[item.schedule?.kind ?? ''] ?? '任务'}>{item.schedule?.kind === 'event' ? 'ϟ' : item.schedule?.kind === 'interval' ? '↻' : '▦'}</span>}
    <TaskPickButton onClick={() => pick(item)} aria-current={selected === item.id ? 'true' : undefined}><strong>{item.title ?? item.instruction}</strong><small>{item.waiting ? '在等你' : pendingFor(item) ? '待送达' : item.dueAt ? time(item.dueAt) : statusLabel[item.status] ?? item.status}</small></TaskPickButton>
  </div>);
  const addTodo = (event: FormEvent) => {
    event.preventDefault(); if (!todo.trim()) return;
    void perform(async () => { const result = await client.create({ prompt: todo.trim(), kind: 'todo', workspace }); setTodo(''); pick(result.task); });
  };
  const editor = <form onSubmit={addTodo} className="task-quick-add"><span aria-hidden>＋</span><Input aria-label="添加待办" placeholder="添加待办，回车" value={todo} onChange={event => setTodo(event.target.value)} disabled={busy} /></form>;
  return <TwoPaneLayout className="tasks-panel" pageType="collection" hasObjectCollection
    listHeader={<div className="tasks-list-header"><SearchInput aria-label="搜索任务" value={search} onChange={event => setSearch(event.target.value)} /><Button size="sm" variant="outline" className="h-auto min-h-9 whitespace-normal py-1" type="button" aria-label="新建任务" onClick={() => { setCreating(true); setSelected(undefined); }}>＋</Button></div>}
    list={<div className="tasks-list"><PaneSelection selection={selected ?? (creating ? "create" : undefined)} />
      <div className="tasks-toolbar"><SegmentedControl className="flex-1" size="sm" ariaLabel="交给谁" value={filter} onValueChange={setFilter} options={[{ value: 'all', label: '全部' }, { value: 'mine', label: '我的' }, { value: 'ai', label: 'AI 的' }] as const} /><SegmentedControl size="sm" ariaLabel="视图" value={view} onValueChange={setView} options={[{ value: 'list', icon: <ListSegmentIcon />, 'aria-label': '清单' }, { value: 'agenda', icon: <AgendaSegmentIcon />, 'aria-label': '日程' }] as const} /></div>
      <div className="tasks-scroll">
        {loading ? <p role="status">正在读取任务…</p> : <>
          {groups.waiting.length > 0 && <section><h3>在等你 <small>{groups.waiting.length}</small></h3>{rows(groups.waiting)}</section>}
          {view === 'list' ? <>
            {filter !== 'ai' && <section><h3>我的待办 <small>{groups.mine.length}</small></h3>{editor}{rows(expandedTodos ? groups.mine : groups.mine.slice(0, 5))}{groups.mine.length > 5 && <Button size="sm" variant="ghost" className="task-more h-auto min-h-9 whitespace-normal py-1" type="button" onClick={() => setExpandedTodos(!expandedTodos)}>{expandedTodos ? '收起' : `还有 ${groups.mine.length - 5} 条`}</Button>}</section>}
            {filter !== 'mine' && <details><summary className={interactiveFocusClass}>AI 按计划在做 <small>{groups.ai.length}</small></summary>{rows(groups.ai)}</details>}
            {groups.unassigned.length > 0 && <details><summary className={interactiveFocusClass}>未分配 <small>{groups.unassigned.length}</small></summary>{rows(groups.unassigned)}</details>}
            <details><summary className={interactiveFocusClass}>已结束 · {allEnded ? '全部' : '最近 7 天'} <small>{(allEnded ? groups.ended : groups.recent).length}</small></summary>{rows(allEnded ? groups.ended : groups.recent)}<Button size="sm" variant="ghost" className="task-more h-auto min-h-9 whitespace-normal py-1" type="button" onClick={() => setAllEnded(!allEnded)}>{allEnded ? '只看最近 7 天' : '查看全部已完成'}</Button></details>
          </> : Object.entries(agenda).map(([key, items]) => <section key={key}><h3>{({ overdue: '已逾期', today: '今天', tomorrow: '明天', week: '本周', later: '以后' } as Record<string, string>)[key]}</h3>{items.length ? rows(items) : <p className="task-muted">没有安排</p>}</section>)}
        </>}
      </div>
      <footer><Button size="sm" variant="outline" className="h-auto min-h-9 whitespace-normal py-1" type="button" disabled={busy} onClick={() => void perform(refresh)}>刷新</Button></footer>
    </div>}
    mainHeader={<div className="tasks-main-header"><TaskBackButton /><span>任务与待办</span>{headerActions}</div>}
    main={<div className="tasks-detail">
      {error && <InlineNotice className="task-notice" tone="destructive" role="alert" action={<div className="flex flex-wrap items-center gap-2"><Button size="sm" variant="outline" className="h-auto min-h-9 whitespace-normal py-1" type="button" onClick={() => void perform(refresh)}>重试</Button>{onOpenConnections && <Button size="sm" variant="outline" className="h-auto min-h-9 whitespace-normal py-1" type="button" onClick={onOpenConnections}>检查连接与授权</Button>}</div>}><p>{/[\u4e00-\u9fff]/.test(error) ? error : '暂时无法加载任务，请检查连接后重试'}</p></InlineNotice>}
      {creating ? <TaskCreateForm key="create" supported={capabilities.createAi} execution={execution} busy={busy} onCancel={() => setCreating(false)} onSubmit={input => void perform(async () => { const result = await client.create(input); pick(result.task); })} /> : task ? <>
        <header><div><span className="task-eyebrow">{isMine(task, webId) ? '我的待办' : kindLabel[task.schedule?.kind ?? ''] ?? '任务'}</span><h2>{task.title ?? task.instruction}</h2></div><span className="task-badge">{pendingFor(task) ? '待送达' : statusLabel[task.status] ?? task.status}</span></header>
        <section><h3>要做什么</h3><p className="task-instruction">{task.instruction}</p></section>
        {isMine(task, webId) ? <TodoEditor key={`${task.id}:${task.updatedAt}`} task={task} busy={busy} onSave={changes => void perform(() => client.update(task.id, changes))} /> : <>
          <section><h3>什么时候</h3><p>{kindLabel[task.schedule?.kind ?? ''] ?? '未设置'} · {(task.schedule?.cron ? cronLabel(task.schedule.cron) : undefined) ?? (task.schedule?.intervalSeconds ? `每 ${task.schedule.intervalSeconds} 秒` : task.schedule?.eventName ?? '待接入')}</p><p>下次运行：{time(task.schedule?.nextRunAt)}</p></section>
          {task.runner && <section><h3>执行器</h3><p>{runnerLabel(task.runner, execution)}</p>{task.deviceId && <p>执行设备 {task.deviceId}</p>}{observed && <p className="task-muted" data-executor-reason={observed.reason?.code}>{boundExecutorStatusText(observed)}</p>}</section>}
          {taskDeviceBinding && task.runner === 'pi:pi' && !task.deviceId &&
            (task.schedule?.kind === 'cron' || task.schedule?.kind === 'interval') &&
            (task.status === 'active' || task.status === 'blocked') &&
            <TaskDeviceBinding key={`${task.id}:${task.updatedAt}`} actions={taskDeviceBinding} task={task} busy={busy}
              onBound={updated => setTasks(current => current.map(item =>
                item.id === task.id && item.updatedAt <= updated.updatedAt ? updated : item))} />}
          <section><h3>能动哪些资料</h3><p className="task-muted">资料授权明细待接入</p></section>
          <div className="task-actions"><Button size="sm" variant="outline" className="h-auto min-h-9 whitespace-normal py-1" type="button" disabled={busy || !['active', 'blocked'].includes(task.status) || !task.schedule} onClick={() => void perform(() => runOnce(task))}>立即运行一次</Button><Button size="sm" variant="outline" className="h-auto min-h-9 whitespace-normal py-1" type="button" disabled={busy || isEnded(task) || !task.schedule || task.schedule.kind === 'once'} onClick={() => void perform(() => client.pause(task.id, !task.schedule?.paused))}>{task.schedule?.paused ? '恢复后续运行' : '暂停后续运行'}</Button></div>
        </>}
        <section><h3>怎么来的</h3>{safeSource(task.source) ? <a className={interactiveFocusClass} href={safeSource(task.source)} target="_blank" rel="noreferrer">查看来源对话</a> : <p className="task-muted">未记录来源</p>}</section>
        <section><h3>最近运行</h3>{runs.length ? runs.map(item => <button type="button" className={`task-run-row ${interactiveFocusClass}`} key={item.id} onClick={() => setRun(item)}><span>{time(item.createdAt)}</span><span>{runStatusLabel(item)}</span></button>) : <p className="task-muted">暂无运行记录</p>}</section>
        {run && <section className="task-run-detail" aria-label="运行详情"><header><h3>这次运行 · {runStatusLabel(run)}</h3><Button size="sm" variant="outline" className="h-auto min-h-9 whitespace-normal py-1" type="button" onClick={() => setRun(undefined)}>关闭</Button></header>
          {run.deliveryState === 'accepted' && <p>执行设备已接收</p>}
          {run.runner && <p>执行器 {runnerLabel(run.runner, execution)}</p>}
          {run.status === 'waiting_input' && (renderApproval ? renderApproval(run) : <p>这次运行在等你确认。继续同一次运行的确认入口待接入。</p>)}
          {run.error && <InlineNotice className="task-notice" tone="destructive" role="alert">{/[\u4e00-\u9fff]/.test(run.error) ? run.error : '本次执行未完成，请检查连接与授权后重试'}</InlineNotice>}
          {run.status === 'failed' && run.deliveryState === 'accepted' && run.runner?.startsWith('acp:') &&
            execution && task.deviceId === execution.deviceId &&
            execution.workspaces?.some(choice => choice.runner === run.runner) && renderRunHistory?.(run)}
          <ol>{steps.map(step => <li key={step.id}><span>{time(step.createdAt)}</span> {step.message ?? step.type}</li>)}</ol>
          {run.status === 'failed' && <><p className="task-muted">以上是已记录的执行步骤；未记录的副作用无法确认。</p>{onOpenConnections && <Button size="sm" variant="outline" className="h-auto min-h-9 whitespace-normal py-1" type="button" onClick={onOpenConnections}>检查并修复连接</Button>}<p className="task-muted">从失败这一步继续 · 待接入</p></>}
          {run.deliveryState !== 'pending' && ['queued', 'running', 'waiting_input', 'waiting_runner'].includes(run.status) && <Button size="sm" variant="outline" className="h-auto min-h-9 whitespace-normal py-1" type="button" disabled={busy || Boolean(run.cancelRequestedAt)} onClick={() => void perform(async () => { const result = await client.stop(run.id); setRun(result.run); setRuns((await client.runs(task.id)).runs); })}>{run.cancelRequestedAt ? '已请求停止' : '停止这次运行'}</Button>}
        </section>}
      </> : <div className="tasks-empty"><span className="task-eyebrow">任务与待办</span><h2>把想做的事，安排好</h2><p>记下自己的待办，或让 AI 按计划完成任务。</p><p className="task-muted">从左边选择一项，查看详情和运行记录。</p></div>}
    </div>}
  />;
}
function TaskPickButton({ onClick, children, ...props }: { onClick: () => void; children: ReactNode; 'aria-current'?: 'true' }) {
  const { openMain } = useWorkspaceLayout();
  return <button className={interactiveFocusClass} type="button" {...props} onClick={() => { onClick(); openMain(); }}>{children}</button>;
}
function PaneSelection({ selection }: { selection?: string }) {
  const { openMain } = useWorkspaceLayout();
  useEffect(() => { if (selection) openMain(); }, [selection, openMain]);
  return null;
}
function TaskBackButton() {
  const { mode, openList } = useWorkspaceLayout();
  const drawer = useContext(WorkspaceDrawerContext);
  return !drawer && mode === 'stack' ? <Button size="sm" variant="outline" className="h-auto min-h-9 whitespace-normal py-1" type="button" onClick={openList} aria-label="返回任务清单">‹</Button> : null;
}
function TodoEditor({ task, busy, onSave }: { task: TaskSummary; busy: boolean; onSave: (changes: TodoChanges) => void }) {
  const [notes, setNotes] = useState(task.notes ?? '');
  const [priority, setPriority] = useState(task.priority ?? 'normal');
  const [due, setDue] = useState(task.dueAt ? new Date(task.dueAt * 1000 - new Date(task.dueAt * 1000).getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '');
  return <form className="task-form" onSubmit={event => { event.preventDefault(); onSave({ notes, priority, dueAt: due ? new Date(due).getTime() / 1000 : null }); }}>
    <label>截止日期<Input type="datetime-local" value={due} onChange={event => setDue(event.target.value)} /></label>
    <label>重要程度<NativeSelect value={priority} onChange={event => setPriority(event.target.value)}><option value="normal">普通</option><option value="high">重要</option><option value="urgent">紧急</option></NativeSelect></label>
    <label>备注<Textarea value={notes} onChange={event => setNotes(event.target.value)} /></label>
    <div className="task-actions"><Button size="sm" variant="outline" className="h-auto min-h-9 whitespace-normal py-1" type="submit" disabled={busy}>保存待办</Button><Button size="sm" variant="outline" className="h-auto min-h-9 whitespace-normal py-1" type="button" disabled={busy} onClick={() => onSave({ completed: task.status !== 'completed' })}>{task.status === 'completed' ? '重新打开' : '标记完成'}</Button></div><p className="task-muted">交给 AI 去做 · 待接入</p>
  </form>;
}
/**
 * Pi's workspace is the approved Pod root from the same scoped catalogue that
 * names the device. `acceptsTaskAssignments` is ACP-only (Pi catalogues may have
 * no executors at all), so Pi eligibility rests on this explicit workspace and
 * its confirmed scheduled-task capability.
 */
function approvedPiWorkspace(execution?: TaskExecutors): string | undefined {
  if (!execution?.deviceId?.trim() || execution.acceptsManagedSchedules !== true || !execution.piWorkspace) return undefined;
  return execution.piWorkspace;
}

function TaskCreateForm({ supported, execution, busy, onSubmit, onCancel }: { supported: boolean; execution?: TaskExecutors; busy: boolean; onSubmit: (input: CreateTask) => void; onCancel: () => void }) {
  const [prompt, setPrompt] = useState(''); const [kind, setKind] = useState<'cron' | 'interval' | 'event'>('cron');
  // The draft remembers the device it was bound to. A later catalogue must not
  // silently move an open draft to another device or approve a workspace.
  const [selection, setSelection] = useState<{ runner: string; workspace?: string; deviceId?: string }>({ runner: 'pi:pi' });
  const [clock, setClock] = useState('09:00'); const [interval, setInterval] = useState(60); const [eventName, setEventName] = useState('');
  const { runner } = selection;
  const deviceId = execution?.deviceId?.trim() ? execution.deviceId : undefined;
  // The advertised Pi workspace and the confirmed scheduling capability are
  // separate facts; only both together authorize a submission.
  const piWorkspace = execution?.piWorkspace;
  const piScheduleApproved = approvedPiWorkspace(execution);
  // A hosted (cloud) execution location is declared by the catalogue, never
  // recognized by id, and is only used after the user explicitly picks it.
  const hosted = execution?.hosting === 'cloud';
  const byRunner = new Map<string, Set<string>>();
  for (const pair of execution?.workspaces ?? []) {
    const workspaces = byRunner.get(pair.runner) ?? new Set<string>();
    workspaces.add(pair.workspace);
    byRunner.set(pair.runner, workspaces);
  }
  // ACP executors remain selectable only when this exact catalogue advertises
  // task assignments and its own reviewed workspace.
  const choices = deviceId && execution?.acceptsTaskAssignments ? execution.executors.filter(executor =>
    executor.probed && executor.availability === 'unverified' && byRunner.has(executor.runner)) : [];
  const selectedRunner = choices.find(executor => executor.runner === runner);
  const workspaces = selectedRunner ? [...(byRunner.get(runner) ?? [])] : [];
  const native = runner !== 'pi:pi';
  const eligibleWorkspaces = native ? workspaces : piScheduleApproved ? [piScheduleApproved] : [];
  // Bind the default Pi draft once, only from this verified catalogue. The
  // guard on `selection.deviceId` deliberately keeps a stale binding stale.
  useEffect(() => {
    if (hosted || selection.deviceId !== undefined || native || !deviceId || !piScheduleApproved) return;
    setSelection({ runner: 'pi:pi', deviceId, workspace: piScheduleApproved });
  }, [deviceId, native, piScheduleApproved, selection.deviceId]);
  // Submission names exactly the draft's runner, device and reviewed workspace.
  // Nothing falls back to the caller's current Pod workspace or a default device.
  const selected = selection.deviceId === deviceId && selection.workspace && eligibleWorkspaces.includes(selection.workspace)
    ? selection.workspace : undefined;
  const valid = Boolean(deviceId && selected);
  const deviceMoved = Boolean(selection.deviceId && selection.deviceId !== deviceId);
  const piWorkspaceMoved = Boolean(!native && selection.deviceId === deviceId && selection.workspace !== undefined &&
    piScheduleApproved !== undefined && selection.workspace !== piScheduleApproved);
  const nativeWorkspaceMoved = Boolean(native && selection.deviceId === deviceId && selection.workspace !== undefined &&
    !workspaces.includes(selection.workspace));
  const selectRunner = (next: string) => {
    // An explicit runner change is the user's fresh approval, so it may rebind
    // to the current catalogue; automatic effects never do.
    if (next === 'pi:pi') {
      setSelection(piScheduleApproved && deviceId ? { runner: next, deviceId, workspace: piScheduleApproved } : { runner: next });
      return;
    }
    const approved = choices.some(executor => executor.runner === next) ? byRunner.get(next) : undefined;
    setSelection({ runner: next, deviceId: approved && deviceId ? deviceId : undefined,
      workspace: approved?.size === 1 ? [...approved][0] : undefined });
  };
  // Rebinding retains the selected runner. Choosing a different runner requires
  // an explicit change in the selector.
  const rebindAction = deviceId && eligibleWorkspaces.length > 0
    ? <Button size="sm" variant="outline" className="h-auto min-h-9 whitespace-normal py-1" type="button" onClick={() => selectRunner(runner)}>重新绑定</Button>
    : undefined;
  return <form className="task-form" onSubmit={event => {
    event.preventDefault();
    if (!supported || !deviceId || !selected) return;
    onSubmit({
      prompt, kind, workspace: selected, runner, deviceId,
      ...(kind === 'cron' ? { cron: `${Number(clock.split(':')[1])} ${Number(clock.split(':')[0])} * * *` } : kind === 'interval' ? { intervalSeconds: interval * 60 } : { eventName }),
    });
  }}>
    <header><h2>新建任务</h2><Button size="sm" variant="outline" className="h-auto min-h-9 whitespace-normal py-1" type="button" onClick={onCancel}>取消</Button></header>
    <label>要做什么<Textarea required value={prompt} placeholder="例如，每天整理我关注的信息" onChange={event => setPrompt(event.target.value)} /></label>
    <fieldset><legend>什么时候</legend><SegmentedControl className="grow" size="sm" ariaLabel="什么时候" value={kind} onValueChange={setKind} options={[{ value: 'cron', label: kindLabel.cron }, { value: 'interval', label: kindLabel.interval }, { value: 'event', label: kindLabel.event }] as const} /></fieldset>
    {kind === 'cron' ? <label>每天几点<Input type="time" required value={clock} onChange={event => setClock(event.target.value)} /><small>按执行环境的时区安排。</small></label> : kind === 'interval' ? <label>每隔多少分钟<Input type="number" min="1" required value={interval} onChange={event => setInterval(Number(event.target.value))} /></label> : <label>事件名称<Input required value={eventName} onChange={event => setEventName(event.target.value)} /></label>}
    {execution?.executors.length ? <ExecutorStatuses execution={execution} /> : null}
    {(choices.length > 0 || native || piWorkspace) && <label>执行器<NativeSelect value={runner} onChange={event => selectRunner(event.target.value)}>
      <option value="pi:pi">Pi</option>
      {native && !selectedRunner && <option value={runner} disabled>{runnerLabel(runner, execution)}</option>}
      {choices.map(executor => <option value={executor.runner} key={executor.runner}>{executor.label} · {deviceId}</option>)}
    </NativeSelect></label>}
    {hosted && deviceId && (execution?.unavailable
      ? <p className="task-muted" data-executor-reason={execution.unavailable.code}>云端执行：{formatExecutorReason(execution.unavailable.code)}</p>
      : piScheduleApproved && !native && <label className="task-hosted-choice">
        <input type="checkbox" checked={selection.deviceId === deviceId}
          onChange={event => setSelection(event.target.checked
            ? { runner: 'pi:pi', deviceId, workspace: piScheduleApproved } : { runner: 'pi:pi' })} />
        在云端执行
      </label>)}
    {hosted && selection.deviceId === deviceId && <p className="task-muted">会话内容保存在你的 Pod 中。</p>}
    {selection.deviceId && !hosted && <p className="task-muted">执行设备 {selection.deviceId}</p>}
    {native && workspaces.length > 0 && <label>工作区<NativeSelect aria-label="工作区" value={selected ?? ''} onChange={event => setSelection({ runner, deviceId: selection.deviceId, workspace: event.target.value })}>
      {selected === undefined && <option value="">请选择已审核的工作区</option>}
      {workspaces.map(approved => <option value={approved} key={approved}>{approved}</option>)}
    </NativeSelect></label>}
    {native && workspaces.length === 0 && <InlineNotice tone="info" role="status">这个执行器还没有已审核的工作区，暂时不能执行。</InlineNotice>}
    {supported && !valid && (!deviceId || (hosted && execution?.unavailable)
      ? <InlineNotice tone="info" role="status">还没有已验证的执行设备，暂时不能创建计划任务。</InlineNotice>
      : hosted && !selection.deviceId && !native
        ? <InlineNotice tone="info" role="status">请明确选择“在云端执行”后再创建计划任务。</InlineNotice>
      : deviceMoved
        ? <InlineNotice tone="info" role="status" action={rebindAction}>执行设备已变化，请重新选择已审核的执行器和工作区。</InlineNotice>
        : !native && !piWorkspace
          ? <InlineNotice tone="info" role="status">Pi 还没有已审核的调度工作区，暂时不能创建计划任务。</InlineNotice>
          : !native && execution?.acceptsManagedSchedules !== true
            ? <InlineNotice tone="info" role="status">Pi 的调度能力尚未确认，暂时不能创建计划任务。</InlineNotice>
            : piWorkspaceMoved
              ? <InlineNotice tone="info" role="status" action={rebindAction}>Pi 已审核的工作区已变化，请重新选择。</InlineNotice>
              : nativeWorkspaceMoved
                ? <InlineNotice tone="info" role="status">已审核的工作区已变化，请重新选择。</InlineNotice>
                : null)}
    {!supported && <InlineNotice tone="info" role="status">代理执行身份待接入。你可以先在清单中添加自己的待办。</InlineNotice>}
    <Button size="sm" variant="outline" className="h-auto min-h-9 whitespace-normal py-1" type="submit" disabled={busy || !supported || !valid || !prompt.trim()}>创建任务</Button>
  </form>;
}

function runnerLabel(runner: string, execution?: TaskExecutors): string {
  if (runner === 'pi' || runner === 'pi:pi') return 'Pi';
  return execution?.executors.find(executor => executor.runner === runner)?.label ?? runner;
}

/**
 * The observed executor row for a focused task, or `undefined` when this device
 * cannot attest to it.
 *
 * The catalog is scoped to one execution device, so the persisted task must name
 * that exact device and the same runner. A legacy task with no `deviceId`, or one
 * bound to a remote device, keeps its configured labels but inherits no local
 * reason, probe or verification fact.
 */
function observedTaskExecutor(task: TaskSummary | undefined, execution?: TaskExecutors) {
  if (!task?.runner || !task.deviceId || !execution || task.deviceId !== execution.deviceId) return undefined;
  if (task.runner === 'pi' || task.runner === 'pi:pi') return undefined;
  return execution.executors.find(executor => executor.runner === task.runner);
}

/** Describe only the facts this device observed for the bound executor. */
function boundExecutorStatusText(executor: NonNullable<ReturnType<typeof observedTaskExecutor>>): string {
  if (executor.probed && executor.availability === 'unverified' && !executor.reason) {
    return '本机已通过能力检查。官方登录与实际运行仍未确认。';
  }
  const detail = executor.reason
    ? formatExecutorReason(executor.reason.code)
    : `${formatExecutorAvailability(executor.availability)}，请在本机执行器状态中检查。`;
  return executor.probed && executor.availability !== 'unverified'
    ? `${formatExecutorCapabilityCheck(executor)}。${detail}`
    : detail;
}

function ExecutorStatuses({ execution }: { execution: TaskExecutors }) {
  return <details>
    <summary className={interactiveFocusClass}>本机执行器状态</summary>
    <ul>
      {execution.executors.map(executor => <li key={executor.runner}>
        <strong>{executor.label}</strong>
        {executor.version && <small> {executor.version}</small>}
        <p className="task-muted">
          {executor.installed ? '已安装' : '未确认安装'} · {formatExecutorCapabilityCheck(executor)} · 登录待确认
        </p>
        <p className="task-muted">{formatExecutorAvailability(executor.availability)} · 官方额度未知</p>
        {executor.reason && <p className="task-muted" data-executor-reason={executor.reason.code}>{formatExecutorReason(executor.reason.code)}</p>}
        {executor.sessionRestore === 'single-turn' && <p className="task-muted">会话仅支持单次执行</p>}
      </li>)}
    </ul>
  </details>;
}

const segmentIconProps = { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;
function ListSegmentIcon() { return <svg {...segmentIconProps}><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" /></svg>; }
function AgendaSegmentIcon() { return <svg {...segmentIconProps}><path d="M4 5h16v15H4zM4 10h16M8 3v4M16 3v4" /></svg>; }
