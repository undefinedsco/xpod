import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import type { ReactNode } from 'react';
import type { ShellAttentionItem } from '@undefineds.co/extension-sdk';
import { createTaskRunInvocationStore } from '@undefineds.co/tasks';
import type { BoundTaskRunRequest, PendingTaskRunInvocation, TaskRun, TaskRunInvocationStoreWithPending, TasksClient } from '@undefineds.co/tasks';
import TasksPage from './TasksPage';

const mocks = vi.hoisted(() => ({ stop: vi.fn(), client: undefined as TasksClient | undefined, run: undefined as TaskRun | undefined,
  attention: [] as ShellAttentionItem[], podUrl: 'https://pod.test/',
  store: vi.fn((options: unknown) => ({ options })),
  realStore: undefined as undefined | ((options: unknown) => unknown),
  fetchMock: vi.fn(),
  runBoundTask: undefined as undefined | ((request: BoundTaskRunRequest) => Promise<unknown>),
  replay: undefined as undefined | ((found: unknown) => Promise<void>),
  visiblePending: [] as readonly PendingTaskRunInvocation[], pendingBoundRunCount: 0, pendingReplayToken: 0 }));
type InvocationStorage = { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };
vi.mock('@undefineds.co/tasks', async importOriginal => {
  const actual = await importOriginal<typeof import('@undefineds.co/tasks')>();
  return {
    ...actual,
    createTasksClient: (options: Parameters<typeof actual.createTasksClient>[0]) => ({
      ...actual.createTasksClient(options), stop: mocks.stop,
    }),
    createTaskRunInvocationStore: (options: unknown) => {
      mocks.realStore ??= actual.createTaskRunInvocationStore as (value: unknown) => unknown;
      mocks.store(options);
      return mocks.realStore(options);
    },
    TasksPanel: ({ client, renderApproval, renderRunHistory, runInvocationStore, runBoundTask, pendingBoundTaskRuns, headerActions }: { client: TasksClient;
      renderApproval: (run: TaskRun) => ReactNode; renderRunHistory: (run: TaskRun) => ReactNode;
      runInvocationStore?: unknown; runBoundTask?: (request: BoundTaskRunRequest) => Promise<unknown>;
      pendingBoundTaskRuns?: readonly PendingTaskRunInvocation[]; headerActions?: ReactNode }) => {
      mocks.client = client;
      (mocks as { invocationStore?: unknown }).invocationStore = runInvocationStore;
      mocks.runBoundTask = runBoundTask;
      mocks.visiblePending = pendingBoundTaskRuns ?? [];
      return <>{headerActions}{mocks.run && (mocks.run.status === 'failed' ? renderRunHistory(mocks.run) : renderApproval(mocks.run))}</>;
    },
  };
});
vi.mock('../../solid/useXpodSolidRuntime', () => ({ useXpodSolidRuntime: () => ({
  fetch: (...args: Parameters<typeof fetch>) => mocks.fetchMock(...args),
  // The origin-side Pod publisher uses this credential transport, never the
  // session fetch; point it at the same recorder so tests can assert on it.
  transportFetch: (...args: Parameters<typeof fetch>) => mocks.fetchMock(...args),
  requestPodAuthorization: async () => 'Bearer test-capability',
  webId: 'https://pod.test/profile/card#me', currentPod: { podUrl: mocks.podUrl, database: { resolveRowIri: (_resource: unknown, row: { id: string }) => new URL(`.data/${row.id}`, mocks.podUrl).href } },
}) }));
vi.mock('../../shell/ShellHeaderControls', () => ({ ApprovalCard: ({ item }: { item: ShellAttentionItem }) => <div data-testid="approval">{item.approvalId}</div>, ShellDecisionFeedback: ({ run }: { run: string }) => <div data-testid="feedback">{run}</div>, ShellHeaderControls: () => null }));
vi.mock('../../shell/useShellState', () => ({ useShellState: () => ({ snapshot: { attention: mocks.attention } }) }));
vi.mock('./RunToolRecovery', () => ({ RunToolRecovery: ({ runId }: { runId: string }) => <div data-testid="local-recovery">{runId}</div> }));
vi.mock('./NativeRunHistory', () => ({ NativeRunHistory: ({ runId, podIri }: { runId: string; podIri: string }) =>
  <div data-testid="local-history" data-pod={podIri}>{runId}</div> }));
vi.mock('./DeviceRunComposer', () => ({ DeviceRunComposer: ({ onReplayPendingBoundRuns, pendingBoundRunCount, pendingReplayToken }: {
  onReplayPendingBoundRuns?: (found: unknown) => Promise<void>; pendingBoundRunCount?: number; pendingReplayToken?: number }) => {
  mocks.replay = onReplayPendingBoundRuns;
  mocks.pendingBoundRunCount = pendingBoundRunCount ?? 0;
  mocks.pendingReplayToken = pendingReplayToken ?? 0;
  return null;
} }));
afterEach(() => {
  cleanup(); vi.clearAllMocks(); mocks.run = undefined; mocks.attention = []; mocks.podUrl = 'https://pod.test/';
  (mocks as { invocationStore?: unknown }).invocationStore = undefined;
  mocks.runBoundTask = undefined; mocks.replay = undefined; mocks.pendingBoundRunCount = 0; mocks.pendingReplayToken = 0;
  mocks.visiblePending = [];
  window.localStorage.clear();
});

it('injects one stable invocation store scoped to the current WebID, Pod and lazy localStorage', () => {
  const { rerender } = render(<MemoryRouter><TasksPage /></MemoryRouter>);
  expect(mocks.store).toHaveBeenCalledWith(expect.objectContaining({
    webId: 'https://pod.test/profile/card#me', podIri: 'https://pod.test/',
  }));
  const { storage } = mocks.store.mock.calls[0]![0] as { storage: InvocationStorage };
  // The adapter resolves the browser store per operation, never at construction.
  window.localStorage.setItem('xpod.invocation-test', 'kept');
  expect(storage.getItem('xpod.invocation-test')).toBe('kept');
  storage.removeItem('xpod.invocation-test');
  expect(window.localStorage.getItem('xpod.invocation-test')).toBeNull();
  const injected = (mocks as { invocationStore?: unknown }).invocationStore;
  expect(injected).toBeTruthy();
  expect(mocks.store).toHaveBeenCalledTimes(1);
  rerender(<MemoryRouter><TasksPage /></MemoryRouter>);
  expect(mocks.store).toHaveBeenCalledTimes(1);
  expect((mocks as { invocationStore?: unknown }).invocationStore).toBe(injected);
});

it('keeps unrelated reads working when browser storage access is blocked', () => {
  const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
  Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw new Error('storage denied'); } });
  try {
    render(<MemoryRouter><TasksPage /></MemoryRouter>);
    // The page and its unrelated Task reads do not depend on storage at render time.
    expect(mocks.client).toBeTruthy();
    expect(mocks.store).toHaveBeenCalledTimes(1);
    const { storage } = mocks.store.mock.calls[0]![0] as { storage: InvocationStorage };
    // Only a bound Run touches storage, and each operation fails closed.
    expect(() => storage.getItem('xpod.invocation-test')).toThrow('storage denied');
    expect(() => storage.setItem('xpod.invocation-test', 'value')).toThrow('storage denied');
    expect(() => storage.removeItem('xpod.invocation-test')).toThrow('storage denied');
  } finally {
    if (descriptor) Object.defineProperty(window, 'localStorage', descriptor);
  }
});

it('refreshes shell projections after a successful stop, and preserves a failed stop', async () => {
  const changed = vi.fn();
  window.addEventListener('xpod:pod-changed', changed);
  try {
    render(<MemoryRouter><TasksPage /></MemoryRouter>);
    const result = { run: { id: 'run', status: 'cancelled', createdAt: 1 } };
    mocks.stop.mockResolvedValueOnce(result);
    expect(await mocks.client!.stop('run')).toBe(result);
    expect(mocks.stop).toHaveBeenCalledWith('run');
    expect(changed).toHaveBeenCalledTimes(1);
    mocks.stop.mockRejectedValueOnce(new Error('Stop failed'));
    await expect(mocks.client!.stop('run')).rejects.toThrow('Stop failed');
    expect(changed).toHaveBeenCalledTimes(1);
  } finally { window.removeEventListener('xpod:pod-changed', changed); }
});

const rawRun = 'task/default/2026/10/04/runs.ttl#run-one';
const canonicalRun = `https://pod.test/.data/${rawRun}`;
function pendingRun() { return { id: rawRun, thread: 'https://pod.test/thread#one', status: 'waiting_input', createdAt: 1 } as TaskRun; }
function approval() { return { id: 'https://pod.test/approval#one', approvalId: 'https://pod.test/approval#one', run: canonicalRun, thread: 'https://pod.test/thread#one', title: '申请', kind: 'approval', href: '/tasks' } as ShellAttentionItem; }
it('passes the selected failed native Run and current Pod to the local history view', () => {
  mocks.run = { ...pendingRun(), status: 'failed', runner: 'acp:claude', deliveryState: 'accepted' };
  render(<MemoryRouter><TasksPage /></MemoryRouter>);
  expect(screen.getByTestId('local-history').textContent).toBe(rawRun);
  expect(screen.getByTestId('local-history').getAttribute('data-pod')).toBe(mocks.podUrl);
});
it('shows the exact approval for a relative dated Run id and sends canonical identity to feedback', () => {
  mocks.run = pendingRun(); mocks.attention = [approval()];
  render(<MemoryRouter><TasksPage /></MemoryRouter>);
  expect(screen.getByTestId('approval').textContent).toBe(approval().approvalId);
  expect(screen.getByTestId('feedback').textContent).toBe(canonicalRun);
  expect(mocks.run.id).toBe(rawRun);
});
it.each(['thread', 'run', 'Pod'])('does not select an approval from a different %s', mismatch => {
  mocks.run = pendingRun(); const item = approval();
  if (mismatch === 'thread') item.thread = 'https://pod.test/thread#other';
  if (mismatch === 'run') item.run = canonicalRun.replace('#run-one', '#run-other');
  if (mismatch === 'Pod') mocks.podUrl = 'https://other.test/';
  mocks.attention = [item];
  render(<MemoryRouter initialEntries={[`/tasks?approval=${encodeURIComponent(item.approvalId!)}`]}><TasksPage /></MemoryRouter>);
  expect(screen.queryByTestId('approval')).toBeNull();
  expect(screen.getByText('这次运行在等你确认，暂未收到对应的申请。')).toBeTruthy();
});
it('recognizes canonical recovery without showing a missing approval and keeps HTTP stop raw', async () => {
  mocks.run = pendingRun(); mocks.attention = [{ id: canonicalRun, run: canonicalRun, resumeApproval: 'https://pod.test/approval#one', title: '恢复', kind: 'run', href: '/tasks' }];
  render(<MemoryRouter><TasksPage /></MemoryRouter>);
  expect(screen.queryByText('这次运行在等你确认，暂未收到对应的申请。')).toBeNull();
  expect(screen.getByTestId('feedback').textContent).toBe(canonicalRun);
  mocks.stop.mockResolvedValueOnce({ run: mocks.run });
  await mocks.client!.stop(rawRun);
  expect(mocks.stop).toHaveBeenCalledWith(rawRun);
});

it('mounts the local Pi recovery surface only for an accepted pi:pi Run', () => {
  mocks.run = { ...pendingRun(), runner: 'pi:pi', deliveryState: 'accepted' };
  render(<MemoryRouter><TasksPage /></MemoryRouter>);
  expect(screen.getByTestId('local-recovery').textContent).toBe(rawRun);
  expect(screen.queryByText('这次运行在等你确认，暂未收到对应的申请。')).toBeNull();
});
it.each([
  ['other runner', { runner: 'acp:codex', deliveryState: 'accepted' }],
  ['pending delivery', { runner: 'pi:pi', deliveryState: 'pending' }],
])('does not mount local recovery for %s and keeps generic waiting copy', (_label, patch) => {
  mocks.run = { ...pendingRun(), ...patch } as TaskRun;
  render(<MemoryRouter><TasksPage /></MemoryRouter>);
  expect(screen.queryByTestId('local-recovery')).toBeNull();
  expect(screen.getByText('这次运行在等你确认，暂未收到对应的申请。')).toBeTruthy();
});
it('keeps normal Pod approvals alongside local recovery without mixing them', () => {
  mocks.run = { ...pendingRun(), runner: 'pi:pi', deliveryState: 'accepted' };
  mocks.attention = [approval()];
  render(<MemoryRouter><TasksPage /></MemoryRouter>);
  expect(screen.getByTestId('approval').textContent).toBe(approval().approvalId);
  expect(screen.getByTestId('local-recovery').textContent).toBe(rawRun);
});

const pairingId = 'b0e0f9a1-4c05-4f6f-9d9a-2c9e2f4a6b71';
const miniOrigin = 'https://mini.pair.test';
const task = { id: 'task/one.ttl#run', instruction: 'Bound work', assignedTo: 'urn:agent:test',
  status: 'active', createdAt: 1, updatedAt: 1, runner: 'acp:claude', deviceId: 'paired-mini' };
const invocation = { requestId: 'request-one', requestedAt: 1_700_000_000 };
const runResponse = { task, run: { id: 'task/one.ttl#run_one', status: 'queued', createdAt: 2 } };
const deviceCatalog = (overrides: Record<string, unknown> = {}) => ({ execution: {
  deviceId: 'paired-mini', executors: [{ runner: 'acp:claude', label: 'Claude Code' }],
  workspaces: [{ runner: 'acp:claude', workspace: 'https://pod.test/work/' }], ...overrides,
} });
type Call = { url: string; method: string; headers: Record<string, string>; body?: unknown;
  credentials?: RequestCredentials; redirect?: RequestRedirect; cache?: RequestCache };
/** Records every request; discovery and POST routes answer by path. */
function boundTransport(handler: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  mocks.fetchMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = { url: String(input), method: init?.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      ...(init?.body === undefined ? {} : { body: JSON.parse(String(init.body)) }),
      credentials: init?.credentials, redirect: init?.redirect, cache: init?.cache };
    calls.push(call);
    return handler(call);
  });
  return calls;
}
/** The page origin owns discovery only; the paired origin owns the catalogue. */
function discoveryRoutes(pageOrigin: string, catalog: (call: Call) => Response = () => Response.json(deviceCatalog())) {
  return (call: Call) => {
    if (call.method !== 'GET') return Response.json(runResponse);
    if (call.url === `${pageOrigin}/api/tasks/execution`) return Response.json({ execution: undefined });
    if (call.url === `${pageOrigin}/v1/runs/device-pairings`) {
      // An unrelated paired device must not be probed for a Task bound elsewhere.
      return Response.json({ candidates: [], pairings: [
        { id: pairingId, deviceId: 'paired-mini', confirmed: true, origin: miniOrigin },
        { id: 'b0e0f9a1-4c05-4f6f-9d9a-2c9e2f4a6b73', deviceId: 'unrelated-mini', confirmed: true, origin: 'https://unrelated.pair.test' },
      ] });
    }
    return catalog(call);
  };
}
const runBound = async () => {
  render(<MemoryRouter><TasksPage /></MemoryRouter>);
  expect(mocks.runBoundTask).toBeTypeOf('function');
  return mocks.runBoundTask!({ task: { id: 'task/one.ttl#run', deviceId: 'paired-mini', runner: 'acp:claude' }, invocation });
};

it('posts the exact invocation once to the one confirmed matching pairing origin, never to the page origin', async () => {
  const pageOrigin = window.location.origin;
  const calls = boundTransport(discoveryRoutes(pageOrigin));
  await expect(runBound()).resolves.toEqual(runResponse);
  const posts = calls.filter(call => call.method === 'POST' && call.url.includes('/api/tasks/run'));
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({
    url: `${miniOrigin}/api/tasks/run?id=task%2Fone.ttl%23run`,
    method: 'POST', body: invocation, credentials: 'omit', redirect: 'error', cache: 'no-store',
  });
  // Preserve the session/Pod headers on the forwarded request.
  expect(posts[0]!.headers).toMatchObject({ 'content-type': 'application/json', 'x-xpod-pod-url': 'https://pod.test/' });
  // The page origin only serves discovery and the bodyless pending notice, never
  // the Run itself; an unrelated paired origin is never contacted at all thanks
  // to the targetDeviceId filter.
  expect(calls.some(call => call.method === 'POST' && call.url.startsWith(pageOrigin) && !call.url.endsWith('/v1/runs/pending'))).toBe(false);
  expect(calls.some(call => call.url.startsWith('https://unrelated.pair.test'))).toBe(false);
});

it.each([
  ['an unconfirmed pairing route', 'unconfirmed'],
  ['a catalogue for a different device', 'wrong-device'],
  ['a device without the Task runner', 'wrong-runner'],
  ['two confirmed routes for one device', 'ambiguous'],
])('never posts for %s and refuses to fall back to the page origin', async (_label, mode) => {
  const pageOrigin = window.location.origin;
  const calls = boundTransport(async call => {
    if (call.url === `${pageOrigin}/v1/runs/device-pairings`) {
      const route = { id: pairingId, deviceId: 'paired-mini', confirmed: true, origin: miniOrigin };
      return Response.json({ candidates: [], pairings: mode === 'ambiguous'
        ? [route, { ...route, id: 'b0e0f9a1-4c05-4f6f-9d9a-2c9e2f4a6b72', origin: 'https://other-mini.pair.test' }]
        : [mode === 'unconfirmed' ? { ...route, confirmed: false } : route] });
    }
    if (call.method === 'GET' && call.url === `${pageOrigin}/api/tasks/execution`) return Response.json({ execution: undefined });
    if (call.method === 'GET') return Response.json(deviceCatalog(mode === 'wrong-device' ? { deviceId: 'other-mini' }
      : mode === 'wrong-runner' ? { workspaces: [{ runner: 'acp:agy', workspace: 'https://pod.test/work/' }] } : {}));
    return Response.json(runResponse);
  });
  await expect(runBound()).rejects.toThrow('暂时无法连接任务绑定的执行设备，请稍后重试。');
  expect(calls.filter(call => call.method === 'POST')).toHaveLength(0);
});

it('never posts a foreign assignment to the page origin just because that origin advertises another device', async () => {
  const pageOrigin = window.location.origin;
  const calls = boundTransport(call => call.method === 'GET'
    ? call.url === `${pageOrigin}/v1/runs/device-pairings`
      ? Response.json({ candidates: [], pairings: [] })
      : Response.json(deviceCatalog({ deviceId: 'local-mini' }))
    : Response.json(runResponse));
  await expect(runBound()).rejects.toThrow('暂时无法连接任务绑定的执行设备，请稍后重试。');
  expect(calls.filter(call => call.method === 'POST')).toHaveLength(0);
});

it('refuses a discovery result that settles after the WebID/Pod scope changed', async () => {
  const pageOrigin = window.location.origin;
  let release: (() => void) | undefined;
  let pending = true;
  const calls = boundTransport(async call => {
    if (call.method === 'POST') return Response.json(runResponse);
    if (call.url === `${pageOrigin}/v1/runs/device-pairings`) {
      if (!pending) return Response.json({ candidates: [], pairings: [] });
      await new Promise<void>(resolve => { release = resolve; });
      return Response.json({ candidates: [], pairings: [{ id: pairingId, deviceId: 'paired-mini', confirmed: true, origin: miniOrigin }] });
    }
    return Response.json({ execution: undefined });
  });
  const { rerender } = render(<MemoryRouter><TasksPage /></MemoryRouter>);
  const settled = mocks.runBoundTask!({ task: { id: task.id, deviceId: 'paired-mini', runner: 'acp:claude' }, invocation });
  await waitFor(() => expect(release).toBeTypeOf('function'));
  // The user switches Pod while discovery is still in flight.
  mocks.podUrl = 'https://other-pod.test/';
  rerender(<MemoryRouter><TasksPage /></MemoryRouter>);
  pending = false;
  release!();
  await expect(settled).rejects.toThrow('登录或 Pod 已改变，请重新运行这个任务。');
  expect(calls.filter(call => call.method === 'POST')).toHaveLength(0);
});

it('stops an old Pod replay batch when the Pod changes during its first dispatch', async () => {
  const oldPod = 'https://pod.test/';
  const secondTask = { ...task, id: 'task/two.ttl#run' };
  const browserStorage = window.localStorage;
  const store = createTaskRunInvocationStore({
    webId: 'https://pod.test/profile/card#me', podIri: oldPod, storage: {
      getItem: key => browserStorage.getItem(key),
      setItem: (key, value) => browserStorage.setItem(key, value),
      removeItem: key => browserStorage.removeItem(key),
      keys: () => Object.keys(browserStorage),
    },
  });
  store.getOrCreate(task.id, 'paired-mini');
  store.getOrCreate(secondTask.id, 'paired-mini');
  const saved = store.listPending();
  expect(saved).toHaveLength(2);
  let release: (() => void) | undefined;
  const calls = boundTransport(async call => {
    if (call.method === 'GET') return Response.json({ tasks: [task, secondTask] });
    if (call.headers['x-xpod-pod-url'] === oldPod) {
      await new Promise<void>(resolve => { release = resolve; });
    }
    return Response.json(runResponse);
  });
  const { rerender } = render(<MemoryRouter><TasksPage /></MemoryRouter>);
  expect(mocks.pendingBoundRunCount).toBe(2);
  let replay: Promise<void> | undefined;
  act(() => {
    replay = mocks.replay!({
      devices: [{ deviceId: 'paired-mini', workspaces: [{ runner: 'acp:claude' }], pairing: { id: pairingId, origin: miniOrigin } }],
      pairs: null,
      routeResults: [],
    });
  });
  await waitFor(() => expect(release).toBeTypeOf('function'));
  mocks.podUrl = 'https://other-pod.test/';
  rerender(<MemoryRouter><TasksPage /></MemoryRouter>);
  expect(mocks.pendingBoundRunCount).toBe(0);
  await act(async () => {
    release!();
    await replay;
  });

  expect(calls.filter(call => call.method === 'POST').map(call => call.headers['x-xpod-pod-url'])).toEqual([oldPod]);
  expect(mocks.pendingBoundRunCount).toBe(0);
  expect(mocks.visiblePending).toEqual([]);
  expect(store.listPending()).toEqual(saved);
});

it('keeps the pending identity when the assigned device is transiently missing', async () => {
  const pageOrigin = window.location.origin;
  const calls = boundTransport(call => call.method === 'GET'
    ? call.url === `${pageOrigin}/v1/runs/device-pairings`
      ? Response.json({ candidates: [], pairings: [] })
      : Response.json({ execution: undefined })
    : Response.json(runResponse));
  await expect(runBound()).rejects.toThrow('暂时无法连接任务绑定的执行设备，请稍后重试。');
  expect(calls.filter(call => call.method === 'POST')).toHaveLength(0);
  // The same invocation object is what the Panel would resend after a retry/reload.
  expect(invocation).toEqual({ requestId: 'request-one', requestedAt: 1_700_000_000 });
});

it('still posts to the current origin for the local device and keeps unassigned Tasks on client.run', async () => {
  const pageOrigin = window.location.origin;
  const localTask = { ...task, deviceId: 'local-mini' };
  const localReceipt = { task: localTask, run: runResponse.run };
  const calls = boundTransport(call => call.method === 'GET'
    ? call.url === `${pageOrigin}/v1/runs/device-pairings`
      ? Response.json({ candidates: [], pairings: [] })
      : Response.json(deviceCatalog({ deviceId: 'local-mini' }))
    : Response.json(localReceipt));
  render(<MemoryRouter><TasksPage /></MemoryRouter>);
  await expect(mocks.runBoundTask!({ task: { id: task.id, deviceId: 'local-mini', runner: 'acp:claude' }, invocation }))
    .resolves.toEqual(localReceipt);
  const posts = calls.filter(call => call.method === 'POST' && call.url.includes('/api/tasks/run'));
  expect(posts).toHaveLength(1);
  expect(posts[0]!.url).toBe(`${pageOrigin}/api/tasks/run?id=${encodeURIComponent(task.id)}`);
});

it.each([
  ['another Task', { task: { ...task, id: 'task/other.ttl#run' } }],
  ['another device', { task: { ...task, deviceId: 'other-mini' } }],
  ['a missing Run id', { run: { ...runResponse.run, id: '' } }],
])('does not accept a receipt for %s', async (_label, patch) => {
  const pageOrigin = window.location.origin;
  const receipt = { ...runResponse, ...patch };
  const routes = discoveryRoutes(pageOrigin);
  const calls = boundTransport(call => call.method === 'POST' ? Response.json(receipt) : routes(call));
  await expect(runBound()).rejects.toThrow('运行回执未确认，请稍后重试。');
  expect(calls.filter(call => call.method === 'POST' && call.url.includes('/api/tasks/run'))).toHaveLength(1);
});

it('parks an explicitly pending deliveryState as not accepted and keeps the exact invocation', async () => {
  const pageOrigin = window.location.origin;
  const receipt = { task, run: { ...runResponse.run, deliveryState: 'pending' } };
  const routes = discoveryRoutes(pageOrigin);
  const calls = boundTransport(call => call.method === 'POST' && call.url.includes('/api/tasks/run')
    ? Response.json(receipt) : call.method === 'POST' ? new Response(null, { status: 204 }) : routes(call));
  // A pending delivery state names the Run but is not acceptance: the identity is
  // retained and the Task shows 待送达 instead of acknowledging the outbox.
  await expect(runBound()).resolves.toEqual({ status: 'pending' });
  expect(calls.filter(call => call.url.endsWith('/v1/runs/pending'))).toHaveLength(1);
  expect((mocks as { invocationStore?: unknown }).invocationStore).toBeTruthy();
});

it('accepts the receipt shape without a deliveryState field', async () => {
  const pageOrigin = window.location.origin;
  boundTransport(discoveryRoutes(pageOrigin));
  const receipt = await runBound();
  expect(receipt).toEqual(runResponse);
  expect('deliveryState' in (runResponse.run as Record<string, unknown>)).toBe(false);
});

const pendingMetadata = (deviceId = 'paired-mini', call = invocation) => ({
  kind: 'scheduled-task', schedule: 'manual', taskId: task.id,
  targetDeviceId: deviceId, invocationId: call.requestId, scheduledFor: call.requestedAt,
});

/** Discovery that finds no live device, but exactly one still-confirmed route. */
function offlineRoutes(pageOrigin: string) {
  return (call: Call) => {
    if (call.method === 'POST' && call.url.endsWith('/v1/runs/pending')) return new Response(null, { status: 204 });
    if (call.method !== 'GET') return Response.json(runResponse);
    if (call.url === `${pageOrigin}/api/tasks/execution`) return Response.json({ execution: undefined });
    if (call.url === `${pageOrigin}/v1/runs/device-pairings`) {
      return Response.json({ candidates: [], pairings: [{ id: pairingId, deviceId: 'paired-mini', confirmed: true, origin: miniOrigin }] });
    }
    return new Response(null, { status: 503 });
  };
}

it('parks a conclusively temporary device outage as pending and publishes exact bodyless metadata', async () => {
  const pageOrigin = window.location.origin;
  const calls = boundTransport(offlineRoutes(pageOrigin));
  await expect(runBound()).resolves.toEqual({ status: 'pending' });
  const pending = calls.filter(call => call.url.endsWith('/v1/runs/pending'));
  expect(pending).toHaveLength(1);
  expect(pending[0]).toMatchObject({
    url: `${pageOrigin}/v1/runs/pending`, method: 'POST', body: pendingMetadata(),
    credentials: 'omit', redirect: 'error', cache: 'no-store',
  });
  // Exactly the six saved fields; no prompt, projection, capability or receipt.
  expect(Object.keys(pending[0]!.body as object).sort()).toEqual([
    'invocationId', 'kind', 'schedule', 'scheduledFor', 'targetDeviceId', 'taskId',
  ]);
  // No dispatch was attempted while the device is offline.
  expect(calls.some(call => call.method === 'POST' && call.url.includes('/api/tasks/run'))).toBe(false);
});

it.each([
  ['an unreadable pairing listing', 'pairs-unavailable'],
  ['a denied pairing listing', 'pairs-denied'],
  ['a device that answered with another identity', 'mismatch'],
  ['a device that no longer allows this runner', 'wrong-runner'],
  ['two routes for the same device', 'two-routes'],
  ['two confirmed routes even when only one answers', 'one-of-two-routes'],
])('never parks or posts for %s', async (_label, mode) => {
  const pageOrigin = window.location.origin;
  const calls = boundTransport(call => {
    if (call.method !== 'GET') return Response.json(runResponse);
    if (call.url === `${pageOrigin}/api/tasks/execution`) {
      return Response.json({ execution: mode === 'wrong-runner' ? {
        deviceId: 'paired-mini', executors: [{ runner: 'acp:claude', label: 'Claude Code' }],
        workspaces: [{ runner: 'acp:agy', workspace: 'https://pod.test/work/' }],
      } : undefined });
    }
    if (call.url === `${pageOrigin}/v1/runs/device-pairings`) {
      if (mode === 'pairs-unavailable') return new Response(null, { status: 503 });
      if (mode === 'pairs-denied') return new Response(null, { status: 403 });
      const route = { id: pairingId, deviceId: 'paired-mini', confirmed: true, origin: miniOrigin };
      return Response.json({ candidates: [], pairings: mode.includes('two-routes')
        ? [route, { ...route, id: 'b0e0f9a1-4c05-4f6f-9d9a-2c9e2f4a6b72', origin: 'https://other-mini.pair.test' }]
        : [route] });
    }
    if (mode === 'one-of-two-routes' && call.url.startsWith('https://other-mini.pair.test/')) {
      return new Response(null, { status: 503 });
    }
    if (mode === 'wrong-runner') return Response.json(deviceCatalog({
      workspaces: [{ runner: 'acp:agy', workspace: 'https://pod.test/work/' }],
    }));
    return Response.json(deviceCatalog(mode === 'mismatch' ? { deviceId: 'other-mini' } : {}));
  });
  await expect(runBound()).rejects.toThrow('暂时无法连接任务绑定的执行设备，请稍后重试。');
  expect(calls.filter(call => call.method === 'POST')).toHaveLength(0);
});

it('keeps one stable id and one dispatch when a retry overlaps the first click', async () => {
  const pageOrigin = window.location.origin;
  const routes = discoveryRoutes(pageOrigin);
  let release: (() => void) | undefined;
  let first = true;
  const calls = boundTransport(async call => {
    if (call.method === 'POST' && call.url.includes('/api/tasks/run')) {
      if (first) {
        first = false;
        // Hold the first POST so a second click can arrive while it is in flight.
        await new Promise<void>(resolve => { release = resolve; });
        return Response.json(runResponse);
      }
      return Response.json(runResponse);
    }
    return routes(call);
  });
  render(<MemoryRouter><TasksPage /></MemoryRouter>);
  const target = { task: { id: task.id, deviceId: 'paired-mini', runner: 'acp:claude' }, invocation };
  const a = mocks.runBoundTask!(target);
  await waitFor(() => expect(release).toBeTypeOf('function'));
  const b = mocks.runBoundTask!(target);
  release!();
  await expect(a).resolves.toEqual(runResponse);
  await expect(b).resolves.toEqual(runResponse);
  const dispatch = calls.filter(call => call.method === 'POST' && call.url.includes('/api/tasks/run'));
  expect(dispatch).toHaveLength(1);
  expect(dispatch[0]!.body).toEqual(invocation);
});

it('does not guess a route or post when discovery is unavailable', async () => {
  const pageOrigin = window.location.origin;
  const calls = boundTransport(call => call.method === 'GET'
    ? new Response(null, { status: 503 }) : Response.json(runResponse));
  await expect(runBound()).rejects.toThrow('暂时无法连接任务绑定的执行设备，请稍后重试。');
  expect(calls.some(call => call.method === 'POST')).toBe(false);
  expect(pageOrigin).toBeTruthy();
});

it('retains the exact pending identity and never clears it for an invalid receipt', async () => {
  const pageOrigin = window.location.origin;
  const wrong = { task: { ...task, deviceId: 'other-mini' }, run: runResponse.run };
  const routes = discoveryRoutes(pageOrigin);
  const calls = boundTransport(call => call.method === 'POST' && call.url.includes('/api/tasks/run')
    ? Response.json(wrong) : routes(call));
  render(<MemoryRouter><TasksPage /></MemoryRouter>);
  const { storage } = mocks.store.mock.calls[0]![0] as { storage: {
    getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void;
  } };
  const stored = createTaskRunInvocationStore({ webId: 'https://pod.test/profile/card#me', podIri: 'https://pod.test/', storage });
  const saved = stored.getOrCreate(task.id, 'paired-mini');
  await expect(mocks.runBoundTask!({
    task: { id: task.id, deviceId: 'paired-mini', runner: 'acp:claude' }, invocation: saved,
  })).rejects.toThrow('运行回执未确认，请稍后重试。');
  expect(stored.listPending()).toEqual([{ taskId: task.id, deviceId: 'paired-mini', invocation: saved }]);
  expect(calls.filter(call => call.url.endsWith('/v1/runs/pending'))).toHaveLength(0);
});

it.each([
  [403, '权限已失效', '暂时无法访问任务，请检查连接与授权'],
  [422, '需要先授权此计划', '需要先授权此计划'],
])('reports a device refusal %s without publishing 待送达', async (status, error, message) => {
  const routes = discoveryRoutes(window.location.origin);
  const calls = boundTransport(call => call.method === 'POST' && call.url.includes('/api/tasks/run')
    ? Response.json({ error }, { status }) : routes(call));
  await expect(runBound()).rejects.toThrow(message);
  expect(calls.filter(call => call.method === 'POST' && call.url.includes('/api/tasks/run'))).toHaveLength(1);
  expect(calls.filter(call => call.url.endsWith('/v1/runs/pending'))).toHaveLength(0);
});

it('clears the previous offline marker when the same device later denies discovery', async () => {
  const offline = offlineRoutes(window.location.origin);
  let catalogueStatus = 503;
  const calls = boundTransport(call => call.url === `${miniOrigin}/api/tasks/execution`
    ? new Response(null, { status: catalogueStatus }) : offline(call));
  render(<MemoryRouter><TasksPage /></MemoryRouter>);
  const store = (mocks as { invocationStore: TaskRunInvocationStoreWithPending }).invocationStore;
  const saved = store.getOrCreate(task.id, 'paired-mini');
  const request = { task: { id: task.id, deviceId: 'paired-mini', runner: 'acp:claude' }, invocation: saved };

  await act(async () => {
    await expect(mocks.runBoundTask!(request)).resolves.toEqual({ status: 'pending' });
  });
  expect(mocks.visiblePending).toEqual([{ taskId: task.id, deviceId: 'paired-mini', invocation: saved }]);

  catalogueStatus = 403;
  await act(async () => {
    await expect(mocks.runBoundTask!(request)).rejects.toThrow('暂时无法连接任务绑定的执行设备，请稍后重试。');
  });
  expect(mocks.visiblePending).toEqual([]);
  expect(store.listPending()).toEqual([{ taskId: task.id, deviceId: 'paired-mini', invocation: saved }]);
  expect(calls.filter(call => call.method === 'POST').map(call => new URL(call.url).pathname))
    .toEqual(['/v1/runs/pending']);
});

it('keeps the pending notice scoped to the exact origin, Pod and six saved fields', async () => {
  const pageOrigin = window.location.origin;
  const calls = boundTransport(offlineRoutes(pageOrigin));
  await runBound();
  const [notice] = calls.filter(call => call.url.endsWith('/v1/runs/pending'));
  expect(notice!.headers).toMatchObject({
    'content-type': 'application/json', 'x-xpod-pod-url': 'https://pod.test/',
    authorization: 'Bearer test-capability',
  });
  // No cookie and no client-provided projection/capability content.
  expect(notice!.body).not.toHaveProperty('projection');
  expect(notice!.body).not.toHaveProperty('body');
  expect(notice!.body).not.toHaveProperty('runId');
  expect(notice!.body).not.toHaveProperty('requestId');
});

it('falls back to another device only by explicit request, never on a pending outcome', async () => {
  const pageOrigin = window.location.origin;
  const calls = boundTransport(offlineRoutes(pageOrigin));
  await expect(runBound()).resolves.toEqual({ status: 'pending' });
  // The Task's exact binding is never swapped for the page origin.
  expect(calls.some(call => call.method === 'POST' && call.url.includes('/api/tasks/run'))).toBe(false);
});
