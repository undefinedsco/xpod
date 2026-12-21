// @vitest-environment jsdom
import React from 'react';
import { WorkspaceDrawerContext } from '@undefineds.co/extension-sdk/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TasksPanel } from '../src/TasksPanel';
import { createTaskRunInvocationStore, isMatchingTaskRunReceipt, type TaskSummary, type TasksClient } from '../src/client';
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const owner = 'https://pod.test/me';
const podIri = 'https://pod.test/';
function memoryStorage(initial?: Record<string, string>) {
  const values = new Map(Object.entries(initial ?? {}));
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
    keys: () => [...values.keys()],
  };
}
function clientFor(tasks: TaskSummary[]): TasksClient {
  return {
    resumeRun: vi.fn(),
    list: vi.fn(async () => ({ tasks, capabilities: { createAi: false, resumeStep: false, handoff: false, approve: false } })),
    create: vi.fn(async input => ({ task: { ...tasks[0], id: 'new', instruction: input.prompt } })),
    update: vi.fn(async id => ({ task: tasks.find(task => task.id === id)! })),
    pause: vi.fn(), run: vi.fn(), runs: vi.fn(async () => ({ runs: [] })),
    steps: vi.fn(async () => ({ steps: [] })), stop: vi.fn(), selection: vi.fn(),
  };
}
describe('shared task body', () => {
  it('binds an existing Pi schedule after an explicit device selection', async () => {
    const task: TaskSummary = {
      id: 'old', instruction: 'Existing Pi schedule', status: 'active', runner: 'pi:pi',
      createdAt: 1, updatedAt: 3, schedule: { kind: 'interval', intervalSeconds: 60, paused: false },
    };
    const client = clientFor([task]);
    const device = { id: 'verified-route', label: 'mini' };
    const list = vi.fn(async () => [device]);
    const bind = vi.fn(async () => ({ ...task, updatedAt: 4, deviceId: 'mini' }));
    render(<TasksPanel client={client} webId={owner} workspace={podIri} selectedTaskId={task.id}
      taskDeviceBinding={{ list, bind }} />);
    fireEvent.click(await screen.findByRole('button', { name: '绑定执行设备' }));
    const select = await screen.findByRole('combobox', { name: '执行设备' });
    const confirm = screen.getByRole('button', { name: '确认绑定' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(select, { target: { value: device.id } });
    fireEvent.click(confirm);
    expect(await screen.findByText('执行设备 mini')).toBeTruthy();
    expect(bind).toHaveBeenCalledWith(task, device, expect.any(AbortSignal));
    expect(client.create).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: '绑定执行设备' })).toBeNull();
  });

  it.each([false, true])('uses the host drawer capability without duplicate back navigation (drawer=%s)', async hosted => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('max-width'), addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const task = { id: 'one', instruction: 'Read', assignedTo: owner, status: 'open', createdAt: 1, updatedAt: 1 };
    render(<WorkspaceDrawerContext.Provider value={hosted ? { open: false } : undefined}><TasksPanel client={clientFor([task])} webId={owner} workspace="https://pod.test/work/" selectedTaskId="one" /></WorkspaceDrawerContext.Provider>);
    await screen.findByRole('heading', { name: 'Read' });
    expect(Boolean(screen.queryByRole('button', { name: '返回任务清单' }))).toBe(!hosted);
  });
  it('limits todos to five, reveals more, and completes through the client', async () => {
    const tasks = Array.from({ length: 7 }, (_, i) => ({ id: `todo${i}`, instruction: `Read ${i}`, assignedTo: owner, status: 'open', createdAt: i, updatedAt: 0 }));
    const client = clientFor(tasks);
    render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" />);
    await screen.findByText('还有 2 条');
    expect(screen.queryByText('Read 6')).toBeNull();
    fireEvent.click(screen.getByText('还有 2 条'));
    expect(screen.getByText('Read 6')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: '完成 Read 0' }));
    await waitFor(() => expect(client.update).toHaveBeenCalledWith('todo0', { completed: true }));
  });
  it('marks unavailable AI creation and never offers a one-shot option', async () => {
    render(<TasksPanel client={clientFor([])} webId={owner} workspace="https://pod.test/work/" />);
    fireEvent.click(screen.getByRole('button', { name: '新建任务' }));
    await screen.findByText('代理执行身份待接入。你可以先在清单中添加自己的待办。');
    expect(screen.getByRole('button', { name: '创建任务' }).hasAttribute('disabled')).toBe(true);
    for (const label of ['定时', '周期', '事件']) expect(screen.getByRole('radio', { name: label })).toBeTruthy();
    expect(screen.queryByRole('radio', { name: '一次' })).toBeNull();
    expect(screen.queryByLabelText('一次')).toBeNull();
  });
  it('shows only probed executor facts and preserves the persisted runner in Task details', async () => {
    const task = {
      id: 'native', instruction: 'Read', assignedTo: 'urn:agent:test', status: 'active',
      createdAt: 1, updatedAt: 1, runner: 'acp:claude',
    };
    const client = clientFor([task]);
    vi.mocked(client.list).mockResolvedValue({
      tasks: [task], capabilities: { createAi: true, resumeStep: false, handoff: false, approve: true },
      execution: { deviceId: 'mini-test', executors: [{
        runner: 'acp:claude', label: 'Claude Code', version: '1.2.3', installed: true, probed: true,
        availability: 'unverified', authenticated: 'unknown', verified: false, quota: null,
        sessionRestore: 'single-turn',
      }] },
    });
    render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" selectedTaskId={task.id} />);
    await screen.findByRole('heading', { name: '执行器' });
    expect(screen.getByText('Claude Code')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '新建任务' }));
    fireEvent.click(await screen.findByText('本机执行器状态'));
    expect(screen.getByText(/已通过能力检查 · 登录待确认/)).toBeTruthy();
    expect(screen.getByText(/真实运行未验证 · 官方额度未知/)).toBeTruthy();
    expect(screen.getByText('会话仅支持单次执行')).toBeTruthy();
  });
  it('reports a completed negotiation for a blocked executor while preserving selection, binding and the available label', async () => {
    const task = {
      id: 'negotiated', instruction: 'Bound capability work', assignedTo: 'urn:agent:test', status: 'active',
      createdAt: 1, updatedAt: 1, runner: 'acp:claude', deviceId: 'mini-test',
    };
    const client = clientFor([task]);
    vi.mocked(client.list).mockResolvedValue({
      tasks: [task], capabilities: { createAi: true, resumeStep: false, handoff: false, approve: true },
      execution: { deviceId: 'mini-test', executors: [
        {
          runner: 'acp:claude', label: 'Claude Code', installed: true, probed: true,
          availability: 'unavailable', authenticated: 'unknown', verified: false, quota: null,
          reason: { code: 'capability-missing' },
        },
        {
          runner: 'acp:agy', label: 'AGY', installed: true, probed: true,
          availability: 'unverified', authenticated: 'unknown', verified: false, quota: null,
        },
      ] },
    });
    const { container } = render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" selectedTaskId={task.id} />);
    await screen.findByRole('heading', { name: '执行器' });
    // A finished handshake that still lacks a required capability is not a pass.
    expect(screen.getByText('已完成能力协商。缺少任务所需的 ACP 能力，请更新执行器后重新检查。')).toBeTruthy();
    expect(container.textContent).not.toContain('本机已通过能力检查');
    // The fix is presentational: selection and the persisted device binding stay.
    expect(screen.getByRole('button', { name: /Bound capability work/ }).getAttribute('aria-current')).toBe('true');
    expect(screen.getByText('执行设备 mini-test')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '新建任务' }));
    fireEvent.click(await screen.findByText('本机执行器状态'));
    const blocked = screen.getByText('Claude Code').closest('li');
    const available = screen.getByText('AGY').closest('li');
    expect(blocked?.textContent).toContain('已安装 · 已完成能力协商 · 登录待确认');
    expect(blocked?.textContent).toContain('缺少任务所需的 ACP 能力，请更新执行器后重新检查。');
    expect(blocked?.querySelector('[data-executor-reason="capability-missing"]')).toBeTruthy();
    // A probed executor whose negotiation actually passed keeps the success label.
    expect(available?.textContent).toContain('已安装 · 已通过能力检查 · 登录待确认');
    expect(available?.querySelector('[data-executor-reason]')).toBeNull();
  });
  it('renders an actionable localized reason without echoing raw vendor or path text', async () => {
    const client = clientFor([]);
    vi.mocked(client.list).mockResolvedValue({
      tasks: [], capabilities: { createAi: true, resumeStep: false, handoff: false, approve: true },
      execution: { deviceId: 'mini-test', acceptsTaskAssignments: true, executors: [
        {
          runner: 'acp:agy', label: 'AGY', installed: true, probed: false, availability: 'update-required',
          authenticated: 'unknown', verified: false, quota: null, reason: { code: 'capability-missing' },
        },
        {
          runner: 'acp:claude', label: 'Claude Code', installed: false, probed: false, availability: 'unavailable',
          authenticated: 'unknown', verified: false, quota: null, reason: { code: 'isolation-failed' },
        },
      ] },
    });
    const { container } = render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" />);
    fireEvent.click(screen.getByRole('button', { name: '新建任务' }));
    fireEvent.click(await screen.findByText('本机执行器状态'));
    expect(screen.getByText('缺少任务所需的 ACP 能力，请更新执行器后重新检查。')).toBeTruthy();
    expect(screen.getByText('系统沙箱隔离检查未通过，当前无法安全启动。')).toBeTruthy();
    // Positive controls: generic lifecycle facts and the honest unknown quota stay.
    expect(screen.getByText(/版本需要更新 · 官方额度未知/)).toBeTruthy();
    expect(screen.getByText(/启动检查未通过 · 官方额度未知/)).toBeTruthy();
    // Blocked executors are never offered as choices.
    expect(screen.queryByRole('option', { name: /AGY/ })).toBeNull();
    expect(screen.queryByRole('option', { name: /Claude Code/ })).toBeNull();
    expect(container.textContent).not.toContain('/opt/');
  });
  it('reflects the persisted task binding without claiming it is runnable', async () => {
    const task = {
      id: 'bound', instruction: 'Read', assignedTo: 'urn:agent:test', status: 'active',
      createdAt: 1, updatedAt: 1, runner: 'acp:claude', deviceId: 'mini-test',
    };
    const client = clientFor([task]);
    vi.mocked(client.list).mockResolvedValue({
      tasks: [task], capabilities: { createAi: true, resumeStep: false, handoff: false, approve: true },
      execution: { deviceId: 'mini-test', executors: [{
        runner: 'acp:claude', label: 'Claude Code', installed: true, probed: false,
        availability: 'unavailable', authenticated: 'unknown', verified: false, quota: null,
        reason: { code: 'isolation-failed' },
      }] },
    });
    const { container } = render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" selectedTaskId="bound" />);
    await screen.findByRole('heading', { name: '执行器' });
    expect(screen.getByText('Claude Code')).toBeTruthy();
    expect(screen.getByText('执行设备 mini-test')).toBeTruthy();
    expect(screen.getByText('系统沙箱隔离检查未通过，当前无法安全启动。')).toBeTruthy();
    // The catalog row is scoped to this exact device.
    expect(container.querySelector('[data-executor-reason="isolation-failed"]')).toBeTruthy();
    // Configured is a separate fact from verified: no login/verification claim.
    expect(container.textContent).not.toContain('已验证');
    expect(container.textContent).not.toContain('已登录');
  });
  it('does not apply a local executor reason to the same runner bound to another device', async () => {
    const remote = {
      id: 'remote', instruction: 'Read remotely', assignedTo: 'urn:agent:test', status: 'active',
      createdAt: 1, updatedAt: 1, runner: 'acp:claude', deviceId: 'remote-device',
    };
    const local = { ...remote, id: 'local', instruction: 'Read locally', deviceId: 'mini-test' };
    const client = clientFor([remote]);
    vi.mocked(client.list).mockResolvedValue({
      tasks: [remote, local], capabilities: { createAi: true, resumeStep: false, handoff: false, approve: true },
      // Same runner, but the catalog belongs to mini-test only.
      execution: { deviceId: 'mini-test', executors: [{
        runner: 'acp:claude', label: 'Claude Code', installed: true, probed: false,
        availability: 'unavailable', authenticated: 'unknown', verified: false, quota: null,
        reason: { code: 'isolation-failed' },
      }] },
    });
    const { container } = render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" selectedTaskId="remote" />);
    await screen.findByRole('heading', { name: 'Read remotely' });
    // Persisted labels survive, but the local reason and availability must not.
    expect(screen.getByText('Claude Code')).toBeTruthy();
    expect(screen.getByText('执行设备 remote-device')).toBeTruthy();
    expect(container.querySelector('[data-executor-reason]')).toBeNull();
    expect(container.textContent).not.toContain('系统沙箱隔离检查未通过');
    expect(container.textContent).not.toContain('启动检查未通过；请在本机执行器状态中检查。');
  });
  it('does not apply a local executor reason to a legacy task with no device binding', async () => {
    const legacy = {
      id: 'legacy', instruction: 'Legacy work', assignedTo: 'urn:agent:test', status: 'active',
      createdAt: 1, updatedAt: 1, runner: 'acp:claude',
    };
    const client = clientFor([legacy]);
    vi.mocked(client.list).mockResolvedValue({
      tasks: [legacy], capabilities: { createAi: true, resumeStep: false, handoff: false, approve: true },
      execution: { deviceId: 'mini-test', executors: [{
        runner: 'acp:claude', label: 'Claude Code', installed: true, probed: false,
        availability: 'unavailable', authenticated: 'unknown', verified: false, quota: null,
        reason: { code: 'isolation-failed' },
      }] },
    });
    const { container } = render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" selectedTaskId="legacy" />);
    await screen.findByRole('heading', { name: 'Legacy work' });
    expect(screen.getByText('Claude Code')).toBeTruthy();
    expect(screen.queryByText(/^执行设备 /)).toBeNull();
    expect(container.querySelector('[data-executor-reason]')).toBeNull();
    expect(container.textContent).not.toContain('系统沙箱隔离检查未通过');
  });
  it('keeps catalog status independent of which task is focused', async () => {
    const remote = {
      id: 'remote', instruction: 'Read remotely', assignedTo: 'urn:agent:test', status: 'active',
      createdAt: 1, updatedAt: 1, runner: 'acp:claude', deviceId: 'remote-device',
    };
    const client = clientFor([remote]);
    vi.mocked(client.list).mockResolvedValue({
      tasks: [remote], capabilities: { createAi: true, resumeStep: false, handoff: false, approve: true },
      execution: { deviceId: 'mini-test', executors: [{
        runner: 'acp:claude', label: 'Claude Code', installed: true, probed: false,
        availability: 'unavailable', authenticated: 'unknown', verified: false, quota: null,
        reason: { code: 'isolation-failed' },
      }] },
    });
    const { container } = render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" selectedTaskId="remote" />);
    await screen.findByRole('heading', { name: 'Read remotely' });
    fireEvent.click(screen.getByRole('button', { name: '新建任务' }));
    fireEvent.click(await screen.findByText('本机执行器状态'));
    // Desktop/catalog status still reports the local device truth.
    expect(screen.getByText('系统沙箱隔离检查未通过，当前无法安全启动。')).toBeTruthy();
    expect(screen.getByText(/启动检查未通过 · 官方额度未知/)).toBeTruthy();
    expect(container.querySelectorAll('[data-executor-reason="isolation-failed"]')).toHaveLength(1);
  });
  it('renders an unconfirmed probe as a neutral retry, not as isolation or capability', async () => {
    const client = clientFor([]);
    vi.mocked(client.list).mockResolvedValue({
      tasks: [], capabilities: { createAi: true, resumeStep: false, handoff: false, approve: true },
      execution: { deviceId: 'mini-test', executors: [
        {
          runner: 'acp:agy', label: 'AGY', installed: true, probed: false,
          availability: 'unavailable', authenticated: 'unknown', verified: false, quota: null,
          reason: { code: 'probe-inconclusive' },
        },
        {
          runner: 'acp:claude', label: 'Claude Code', installed: true, probed: false,
          availability: 'unavailable', authenticated: 'unknown', verified: false, quota: null,
          reason: { code: 'probe-inconclusive' },
        },
      ] },
    });
    const { container } = render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" />);
    fireEvent.click(screen.getByRole('button', { name: '新建任务' }));
    fireEvent.click(await screen.findByText('本机执行器状态'));
    expect(screen.getAllByText('这次检查没有完成，暂时无法确认执行器状态，请稍后重新检查。')).toHaveLength(2);
    // Positive controls: the neutral text must not masquerade as an established cause.
    expect(container.textContent).not.toContain('系统沙箱隔离检查未通过');
    expect(container.textContent).not.toContain('缺少任务所需的 ACP 能力');
    expect(container.textContent).not.toContain('执行器版本与已审核版本不一致');
    expect(container.querySelectorAll('[data-executor-reason="probe-inconclusive"]')).toHaveLength(2);
    // Unselectable: never offered as a choice.
    expect(screen.queryByRole('option', { name: /AGY/ })).toBeNull();
    expect(screen.queryByRole('option', { name: /Claude Code/ })).toBeNull();
  });
  it('does not invent a reason when the backend sends none', async () => {
    const client = clientFor([]);
    vi.mocked(client.list).mockResolvedValue({
      tasks: [], capabilities: { createAi: true, resumeStep: false, handoff: false, approve: true },
      execution: { deviceId: 'mini-test', executors: [{
        runner: 'acp:claude', label: 'Claude Code', installed: true, probed: false,
        availability: 'unavailable', authenticated: 'unknown', verified: false, quota: null,
      }] },
    });
    const { container } = render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" />);
    fireEvent.click(screen.getByRole('button', { name: '新建任务' }));
    fireEvent.click(await screen.findByText('本机执行器状态'));
    expect(container.querySelector('[data-executor-reason]')).toBeNull();
    expect(screen.getByText(/启动检查未通过 · 官方额度未知/)).toBeTruthy();
  });
  it('uses only catalog-approved workspace pairs and posts the exact chosen destination', async () => {
    const client = clientFor([]);
    vi.mocked(client.list).mockResolvedValue({
      tasks: [], capabilities: { createAi: true, resumeStep: false, handoff: false, approve: true },
      execution: { deviceId: 'mini-test', acceptsTaskAssignments: true, executors: [
        {
          runner: 'acp:claude', label: 'Claude Code', installed: true, probed: true,
          availability: 'unverified', authenticated: 'unknown', verified: false, quota: null,
        },
        {
          runner: 'acp:agy', label: 'AGY', installed: true, probed: true,
          availability: 'unverified', authenticated: 'unknown', verified: false, quota: null,
        },
      ], workspaces: [
        { runner: 'acp:claude', workspace: 'https://pod.test/work/claude-a/' },
        { runner: 'acp:claude', workspace: 'https://pod.test/work/claude-b/' },
        // A foreign runner is not offered by this device and must never leak in.
        { runner: 'acp:codex', workspace: 'https://pod.test/work/foreign/' },
      ] },
    });
    vi.mocked(client.create).mockResolvedValue({
      task: { id: 'created', instruction: 'Read', createdAt: 1, updatedAt: 1, status: 'active' },
    });
    render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/" />);
    fireEvent.click(screen.getByRole('button', { name: '新建任务' }));
    fireEvent.change(await screen.findByLabelText('执行器'), { target: { value: 'acp:claude' } });
    const workspaces = screen.getByLabelText('工作区') as HTMLSelectElement;
    // Two approved pairs for this runner require an explicit pick; no implicit default.
    expect(workspaces.value).toBe('');
    const offered = Array.from(workspaces.options).map(option => option.value);
    expect(offered).toEqual(['', 'https://pod.test/work/claude-a/', 'https://pod.test/work/claude-b/']);
    expect(offered).not.toContain('https://pod.test/work/foreign/');
    expect(screen.queryByRole('option', { name: /AGY/u })).toBeNull();
    // Legacy/default control stays: Pi is still the default and needs no workspace pick.
    expect(screen.getByRole('option', { name: 'Pi' })).toBeTruthy();
    fireEvent.change(workspaces, { target: { value: 'https://pod.test/work/claude-b/' } });
    fireEvent.change(screen.getByLabelText('要做什么'), { target: { value: 'Read' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(client.create).toHaveBeenCalledWith(expect.objectContaining({
      runner: 'acp:claude', deviceId: 'mini-test', workspace: 'https://pod.test/work/claude-b/',
    })));
  });
  it('keeps the pending task unsubmitted when the selected device or workspace changes', async () => {
    const client = clientFor([]);
    const other = clientFor([]);
    const capabilities = { createAi: true, resumeStep: false, handoff: false, approve: true };
    const executors = [{
      runner: 'acp:claude', label: 'Claude Code', installed: true, probed: true,
      availability: 'unverified', authenticated: 'unknown', verified: false, quota: null,
    }] as const;
    const original = 'https://pod.test/work/approved/';
    const later = 'https://pod.test/work/replacement/';
    vi.mocked(client.list).mockResolvedValue({
      tasks: [], capabilities, execution: { deviceId: 'mini-test', acceptsTaskAssignments: true,
        executors: [...executors], workspaces: [{ runner: 'acp:claude', workspace: original }] },
    });
    vi.mocked(other.list).mockResolvedValue({
      tasks: [], capabilities, execution: { deviceId: 'other-mini', acceptsTaskAssignments: true,
        executors: [...executors], workspaces: [{ runner: 'acp:claude', workspace: later }] },
    });
    const { rerender } = render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/" />);
    fireEvent.click(screen.getByRole('button', { name: '新建任务' }));
    fireEvent.change(await screen.findByLabelText('执行器'), { target: { value: 'acp:claude' } });
    expect((screen.getByLabelText('工作区') as HTMLSelectElement).value).toBe(original);
    fireEvent.change(screen.getByLabelText('要做什么'), { target: { value: 'Read' } });
    rerender(<TasksPanel client={other} webId={owner} workspace="https://pod.test/" />);
    await screen.findByRole('option', { name: later });
    expect((screen.getByLabelText('工作区') as HTMLSelectElement).value).toBe('');
    const create = screen.getByRole('button', { name: '创建任务' }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    fireEvent.click(create);
    expect(client.create).not.toHaveBeenCalled();
    expect(other.create).not.toHaveBeenCalled();
  });
  it('sends the selected executor and device when creating a scheduled task', async () => {
    const client = clientFor([]);
    vi.mocked(client.list).mockResolvedValue({
      tasks: [], capabilities: { createAi: true, resumeStep: false, handoff: false, approve: true },
      execution: { deviceId: 'mini-test', acceptsTaskAssignments: true, executors: [{
        runner: 'acp:claude', label: 'Claude Code', installed: true, probed: true,
        availability: 'unverified', authenticated: 'unknown', verified: false, quota: null,
      }], workspaces: [{ runner: 'acp:claude', workspace: 'https://pod.test/work/approved/' }] },
    });
    vi.mocked(client.create).mockResolvedValue({
      task: { id: 'created', instruction: 'Read', createdAt: 1, updatedAt: 1, status: 'active' },
    });
    render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" />);
    fireEvent.click(screen.getByRole('button', { name: '新建任务' }));
    fireEvent.change(await screen.findByLabelText('执行器'), { target: { value: 'acp:claude' } });
    // A single approved pair is preselected, never the host's Pod-root workspace.
    expect((screen.getByLabelText('工作区') as HTMLSelectElement).value).toBe('https://pod.test/work/approved/');
    fireEvent.change(screen.getByLabelText('要做什么'), { target: { value: 'Read' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(client.create).toHaveBeenCalledWith(expect.objectContaining({
      runner: 'acp:claude', deviceId: 'mini-test', workspace: 'https://pod.test/work/approved/',
    })));
  });
  it('shows delivery separately from execution and stops only a bound Run', async () => {
    const task = { id: 'scheduled', instruction: 'Read', assignedTo: owner, status: 'active', createdAt: 1, updatedAt: 1 };
    const client = clientFor([task]);
    vi.mocked(client.runs).mockResolvedValue({ runs: [
      { id: 'pending', status: 'queued', deliveryState: 'pending', createdAt: 1 },
      { id: 'accepted', status: 'running', deliveryState: 'accepted', createdAt: 2 },
    ] });
    render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" selectedTaskId={task.id} />);
    fireEvent.click(await screen.findByRole('button', { name: /待送达/ }));
    expect(screen.getByRole('heading', { name: /这次运行 · 待送达/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '停止这次运行' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /进行中/ }));
    expect(screen.getByText('执行设备已接收')).toBeTruthy();
    expect(screen.getByRole('button', { name: '停止这次运行' })).toBeTruthy();
  });
  it.each(['local', 'another device', 'pending delivery', 'unapproved executor'])(
    'offers local history for a failed task run only in the approved device scope (%s)', async mode => {
      const runner = 'acp:claude';
      const task = { id: 'native-task', instruction: 'Read', assignedTo: 'https://pod.test/agent#id',
        deviceId: mode === 'another device' ? 'other-device' : 'mini', status: 'active',
        createdAt: 1, updatedAt: 1, runner };
      const run = { id: 'native-run', status: 'failed', runner, createdAt: 2,
        deliveryState: mode === 'pending delivery' ? 'pending' as const : 'accepted' as const };
      const client = clientFor([task]);
      vi.mocked(client.list).mockResolvedValue({
        tasks: [task], capabilities: { createAi: true, resumeStep: false, handoff: false, approve: false },
        execution: { deviceId: 'mini', executors: [],
          workspaces: [{ runner: mode === 'unapproved executor' ? 'acp:agy' : runner, workspace: 'https://pod.test/work/' }] },
      });
      vi.mocked(client.runs).mockResolvedValue({ runs: [run] });
      const renderRunHistory = vi.fn(() => <p>本机历史测试入口</p>);
      render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" selectedTaskId={task.id}
        renderRunHistory={renderRunHistory} />);
      fireEvent.click(await screen.findByRole('button', { name: /失败|待送达/ }));
      if (mode === 'local') {
        expect(screen.getByText('本机历史测试入口')).toBeTruthy();
        expect(renderRunHistory).toHaveBeenCalledWith(run);
      } else {
        expect(renderRunHistory).not.toHaveBeenCalled();
      }
    });
  it('opens a full Task IRI supplied by a host notification', async () => {
    const task = { id: 'index.ttl#one', iri: 'https://pod.test/.data/task/index.ttl#one', instruction: 'Read', assignedTo: owner, status: 'open', createdAt: 1, updatedAt: 1 };
    render(<TasksPanel client={clientFor([task])} webId={owner} workspace="https://pod.test/work/" selectedTaskId={task.iri} />);
    expect(await screen.findByRole('heading', { name: 'Read' })).toBeTruthy();
  });
  it('switches assignment filter and view through shared single-choice controls', async () => {
    const tasks = [
      { id: 'mine1', instruction: 'Mine only', assignedTo: owner, status: 'open', createdAt: 1, updatedAt: 1 },
      { id: 'ai1', instruction: 'AI schedule', assignedTo: 'https://pod.test/ai', status: 'active', createdAt: 2, updatedAt: 2, schedule: { kind: 'cron', cron: '0 8 * * *', nextRunAt: 4102444800, paused: false } },
    ];
    render(<TasksPanel client={clientFor(tasks)} webId={owner} workspace="https://pod.test/work/" />);
    await screen.findByText('Mine only');

    expect(screen.getByRole('radiogroup', { name: '交给谁' })).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'AI 的' }));
    expect((screen.getByRole('radio', { name: 'AI 的' }) as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByText('Mine only')).toBeNull();
    expect(screen.getByText('AI schedule')).toBeTruthy();

    fireEvent.click(screen.getByRole('radio', { name: '日程' }));
    expect((screen.getByRole('radio', { name: '日程' }) as HTMLInputElement).checked).toBe(true);
  });
});

 it('preserves todo form values and binds a Pi schedule to the approved catalogue device and workspace', async () => {
    const task = { id: 'todo', instruction: 'Read', assignedTo: owner, status: 'open', createdAt: 1, updatedAt: 1 };
    const client = clientFor([task]);
    vi.mocked(client.list).mockResolvedValue({
      tasks: [task], capabilities: { createAi: true, resumeStep: false, handoff: false, approve: false },
      // A Pi-only catalogue has no executors and no acceptsTaskAssignments.
      execution: { deviceId: 'mini-test', piWorkspace: podIri, continuesPi: true, acceptsManagedSchedules: true, executors: [] },
    });
    render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" selectedTaskId="todo" />);
    await screen.findByRole('heading', { name: 'Read' });
    fireEvent.change(screen.getByLabelText('备注'), { target: { value: 'Keep notes' } });
    fireEvent.change(screen.getByLabelText('重要程度'), { target: { value: 'urgent' } });
    fireEvent.change(screen.getByLabelText('截止日期'), { target: { value: '2026-10-03T09:30' } });
    fireEvent.click(screen.getByRole('button', { name: '保存待办' }));
    await waitFor(() => expect(client.update).toHaveBeenCalledWith('todo', { notes: 'Keep notes', priority: 'urgent', dueAt: new Date('2026-10-03T09:30').getTime() / 1000 }));
    await waitFor(() => expect(screen.getByRole('button', { name: '保存待办' }).hasAttribute('disabled')).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '新建任务' }));
    fireEvent.change(screen.getByLabelText('要做什么'), { target: { value: 'Read news' } });
    fireEvent.click(screen.getByRole('radio', { name: '周期' }));
    fireEvent.change(screen.getByLabelText('每隔多少分钟'), { target: { value: '15' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(client.create).toHaveBeenCalledWith({
      prompt: 'Read news', kind: 'interval', intervalSeconds: 900,
      runner: 'pi:pi', deviceId: 'mini-test', workspace: podIri,
    }));
  });

  it('requires an explicit cloud choice and notes that session content stays in the Pod', async () => {
    const client = clientFor([]);
    vi.mocked(client.list).mockResolvedValue({
      tasks: [], capabilities: { createAi: true, resumeStep: false, handoff: false, approve: true },
      execution: { deviceId: 'xpod-cloud', hosting: 'cloud', piWorkspace: podIri, acceptsManagedSchedules: true, executors: [] },
    });
    render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" />);
    fireEvent.click(screen.getByRole('button', { name: '新建任务' }));
    fireEvent.change(await screen.findByLabelText('要做什么'), { target: { value: 'Read news' } });
    const create = screen.getByRole('button', { name: '创建任务' }) as HTMLButtonElement;
    // Not pre-selected: the hosted location is never the silent default.
    expect(create.disabled).toBe(true);
    expect(screen.queryByText('会话内容保存在你的 Pod 中。')).toBeNull();
    expect(screen.queryByText(/xpod-cloud/u)).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: '在云端执行' }));
    expect(screen.getByText('会话内容保存在你的 Pod 中。')).toBeTruthy();
    fireEvent.click(create);
    await waitFor(() => expect(client.create).toHaveBeenCalledWith({
      prompt: 'Read news', kind: 'cron', cron: '0 9 * * *', runner: 'pi:pi', deviceId: 'xpod-cloud', workspace: podIri,
    }));
  });

  it('shows a non-enrolled cloud location as unavailable with a neutral reason', async () => {
    const client = clientFor([]);
    vi.mocked(client.list).mockResolvedValue({
      tasks: [], capabilities: { createAi: false, resumeStep: false, handoff: false, approve: true },
      execution: { deviceId: 'xpod-cloud', hosting: 'cloud', unavailable: { code: 'entitlement-required' }, executors: [] },
    });
    render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" />);
    fireEvent.click(screen.getByRole('button', { name: '新建任务' }));
    const reason = await screen.findByText('云端执行：云端执行尚未对此账号开放。');
    expect(reason.getAttribute('data-executor-reason')).toBe('entitlement-required');
    expect(screen.queryByRole('checkbox', { name: '在云端执行' })).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('creates a Pi schedule from the Pi workspace without requiring an ACP executor', async () => {
    const client = clientFor([]);
    vi.mocked(client.list).mockResolvedValue({
      tasks: [], capabilities: { createAi: true, resumeStep: false, handoff: false, approve: true },
      execution: { deviceId: 'mini-test', piWorkspace: podIri, continuesPi: true, acceptsManagedSchedules: true, executors: [] },
    });
    render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" />);
    fireEvent.click(screen.getByRole('button', { name: '新建任务' }));
    // Pi remains the default and is offered even though this catalogue has no executors.
    expect(((await screen.findByLabelText('执行器')) as HTMLSelectElement).value).toBe('pi:pi');
    fireEvent.change(screen.getByLabelText('要做什么'), { target: { value: 'Read news' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(client.create).toHaveBeenCalledWith({
      prompt: 'Read news', kind: 'cron', cron: '0 9 * * *',
      runner: 'pi:pi', deviceId: 'mini-test', workspace: podIri,
    }));
  });

  it.each([
    ['an absent catalogue', undefined],
    ['an unavailable Pi workspace', { deviceId: 'mini-test', executors: [] }],
    ['a Pi workspace without a confirmed schedule capability', { deviceId: 'mini-test', piWorkspace: podIri, executors: [] }],
    ['a catalogue without a device', { acceptsManagedSchedules: true as const, piWorkspace: podIri, executors: [] }],
  ])('refuses to submit without a verified scope and eligible device (%s)', async (_label, execution) => {
    const client = clientFor([]);
    vi.mocked(client.list).mockResolvedValue({
      tasks: [], capabilities: { createAi: true, resumeStep: false, handoff: false, approve: true },
      ...(execution && { execution: execution as never }),
    });
    render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" />);
    fireEvent.click(screen.getByRole('button', { name: '新建任务' }));
    fireEvent.change(await screen.findByLabelText('要做什么'), { target: { value: 'Read news' } });
    const create = screen.getByRole('button', { name: '创建任务' }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    fireEvent.click(create);
    expect(client.create).not.toHaveBeenCalled();
  });

  it('does not rebind an open draft when the discovered device changes', async () => {
    const client = clientFor([]);
    const later = clientFor([]);
    const capabilities = { createAi: true, resumeStep: false, handoff: false, approve: true };
    vi.mocked(client.list).mockResolvedValue({
      tasks: [], capabilities,
      execution: { deviceId: 'mini-test', piWorkspace: podIri, continuesPi: true, acceptsManagedSchedules: true, executors: [] },
    });
    vi.mocked(later.list).mockResolvedValue({
      tasks: [], capabilities,
      execution: { deviceId: 'replacement-mini', piWorkspace: podIri, continuesPi: true, acceptsManagedSchedules: true, executors: [] },
    });
    const { rerender } = render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" />);
    fireEvent.click(screen.getByRole('button', { name: '新建任务' }));
    fireEvent.change(await screen.findByLabelText('要做什么'), { target: { value: 'Read news' } });
    rerender(<TasksPanel client={later} webId={owner} workspace="https://pod.test/work/" />);
    const notice = await screen.findByText('执行设备已变化，请重新选择已审核的执行器和工作区。');
    expect(notice).toBeTruthy();
    // The stale binding is never silently re-sent to either client.
    const create = screen.getByRole('button', { name: '创建任务' }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    fireEvent.click(create);
    expect(client.create).not.toHaveBeenCalled();
    expect(later.create).not.toHaveBeenCalled();
    // Only the user's explicit re-approval binds the draft to the new device.
    fireEvent.click(screen.getByRole('button', { name: '重新绑定' }));
    await waitFor(() => expect(screen.queryByText('执行设备已变化，请重新选择已审核的执行器和工作区。')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(later.create).toHaveBeenCalledWith({
      prompt: 'Read news', kind: 'cron', cron: '0 9 * * *',
      runner: 'pi:pi', deviceId: 'replacement-mini', workspace: podIri,
    }));
    expect(client.create).not.toHaveBeenCalled();
  });

  it('keeps a reviewed ACP workspace selected while the catalog device is unchanged', async () => {
    const client = clientFor([]);
    vi.mocked(client.list).mockResolvedValue({
      tasks: [], capabilities: { createAi: true, resumeStep: false, handoff: false, approve: true },
      execution: { deviceId: 'mini-test', acceptsTaskAssignments: true, executors: [{
        runner: 'acp:claude', label: 'Claude Code', installed: true, probed: true,
        availability: 'unverified', authenticated: 'unknown', verified: false, quota: null,
      }], workspaces: [
        { runner: 'acp:claude', workspace: 'https://pod.test/work/a/' },
        { runner: 'acp:claude', workspace: 'https://pod.test/work/b/' },
      ] },
    });
    render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/" />);
    fireEvent.click(screen.getByRole('button', { name: '新建任务' }));
    fireEvent.change(await screen.findByLabelText('执行器'), { target: { value: 'acp:claude' } });
    fireEvent.change(screen.getByLabelText('工作区'), { target: { value: 'https://pod.test/work/b/' } });
    fireEvent.change(screen.getByLabelText('要做什么'), { target: { value: 'Read' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(client.create).toHaveBeenCalledWith(expect.objectContaining({
      runner: 'acp:claude', deviceId: 'mini-test', workspace: 'https://pod.test/work/b/',
    })));
  });

  it('requires an explicit runner change when a replacement device only offers Pi', async () => {
    const client = clientFor([]);
    const later = clientFor([]);
    const capabilities = { createAi: true, resumeStep: false, handoff: false, approve: true };
    vi.mocked(client.list).mockResolvedValue({
      tasks: [], capabilities,
      execution: { deviceId: 'claude-mini', acceptsTaskAssignments: true, executors: [{
        runner: 'acp:claude', label: 'Claude Code', installed: true, probed: true,
        availability: 'unverified', authenticated: 'unknown', verified: false, quota: null,
      }], workspaces: [{ runner: 'acp:claude', workspace: 'https://pod.test/work/' }] },
    });
    vi.mocked(later.list).mockResolvedValue({
      tasks: [], capabilities,
      execution: { deviceId: 'pi-mini', piWorkspace: podIri, continuesPi: true, acceptsManagedSchedules: true, executors: [] },
    });
    const { rerender } = render(<TasksPanel client={client} webId={owner} workspace={podIri} />);
    fireEvent.click(screen.getByRole('button', { name: '新建任务' }));
    fireEvent.change(await screen.findByLabelText('执行器'), { target: { value: 'acp:claude' } });
    fireEvent.change(screen.getByLabelText('要做什么'), { target: { value: 'Keep the original draft' } });
    rerender(<TasksPanel client={later} webId={owner} workspace={podIri} />);
    await screen.findByText('执行设备已变化，请重新选择已审核的执行器和工作区。');
    expect((screen.getByRole('button', { name: '创建任务' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: '重新绑定' })).toBeNull();
    expect((screen.getByLabelText('执行器') as HTMLSelectElement).value).toBe('acp:claude');
    fireEvent.change(screen.getByLabelText('执行器'), { target: { value: 'pi:pi' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(later.create).toHaveBeenCalledWith(expect.objectContaining({
      prompt: 'Keep the original draft', runner: 'pi:pi', deviceId: 'pi-mini', workspace: podIri,
    })));
    expect(client.create).not.toHaveBeenCalled();
  });

describe('scheduled task behavior', () => {
  const aiOwner = 'https://pod.test/ai';
  it('renders the kind glyph and accessible label for cron, interval and event', async () => {
    const tasks = [
      { id: 'cron', instruction: 'Cron task', assignedTo: aiOwner, status: 'active', createdAt: 1, updatedAt: 1, schedule: { kind: 'cron' as const, cron: '0 8 * * *' } },
      { id: 'interval', instruction: 'Interval task', assignedTo: aiOwner, status: 'active', createdAt: 2, updatedAt: 2, schedule: { kind: 'interval' as const, intervalSeconds: 60 } },
      { id: 'event', instruction: 'Event task', assignedTo: aiOwner, status: 'active', createdAt: 3, updatedAt: 3, schedule: { kind: 'event' as const, eventName: 'deploy' } },
    ];
    const { container } = render(<TasksPanel client={clientFor(tasks)} webId={owner} workspace="https://pod.test/work/" />);
    await screen.findByText('Cron task');
    expect(container.querySelector('[aria-label="定时"]')?.textContent).toBe('▦');
    expect(container.querySelector('[aria-label="周期"]')?.textContent).toBe('↻');
    expect(container.querySelector('[aria-label="事件"]')?.textContent).toBe('ϟ');
  });
  it('runs, pauses future runs, and stops the current run through distinct client commands', async () => {
    const task = { id: 'sched', instruction: 'Scheduled', assignedTo: aiOwner, status: 'active', createdAt: 1, updatedAt: 1, schedule: { kind: 'cron' as const, cron: '0 8 * * *', paused: false } };
    const runningRun = { id: 'run1', status: 'running', createdAt: 1 };
    const client = clientFor([task]);
    vi.mocked(client.run).mockResolvedValue({ run: runningRun } as never);
    vi.mocked(client.runs).mockResolvedValue({ runs: [runningRun] } as never);
    vi.mocked(client.stop).mockResolvedValue({ run: { ...runningRun, cancelRequestedAt: 5 } } as never);
    render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" selectedTaskId="sched" />);
    await screen.findByRole('heading', { name: 'Scheduled' });
    fireEvent.click(screen.getByRole('button', { name: '立即运行一次' }));
    await waitFor(() => expect(client.run).toHaveBeenCalledWith('sched'));
    fireEvent.click(screen.getByRole('button', { name: '暂停后续运行' }));
    await waitFor(() => expect(client.pause).toHaveBeenCalledWith('sched', true));
    fireEvent.click(await screen.findByRole('button', { name: '停止这次运行' }));
    await waitFor(() => expect(client.stop).toHaveBeenCalledWith('run1'));
  });
  it('reuses the pending device invocation when a manual Run response is lost', async () => {
    const task = { id: 'native', instruction: 'Native task', assignedTo: aiOwner, status: 'active',
      createdAt: 1, updatedAt: 1, runner: 'acp:claude',
      schedule: { kind: 'interval' as const, intervalSeconds: 60, paused: false } };
    const client = clientFor([task]);
    vi.mocked(client.run).mockRejectedValueOnce(new Error('回执未送达')).mockResolvedValueOnce({
      task, run: { id: 'committed', status: 'queued', createdAt: 2 },
    });
    render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" selectedTaskId={task.id} />);
    const button = await screen.findByRole('button', { name: '立即运行一次' });
    fireEvent.click(button);
    await screen.findByRole('alert');
    fireEvent.click(button);
    await waitFor(() => expect(client.run).toHaveBeenCalledTimes(2));
    const invocation = vi.mocked(client.run).mock.calls[0]?.[1];
    expect(invocation).toMatchObject({ requestId: expect.any(String), requestedAt: expect.any(Number) });
    expect(client.run).toHaveBeenLastCalledWith('native', invocation);
    // Receipt acknowledges the identity, so the next intentional action is distinct.
    fireEvent.click(button);
    await waitFor(() => expect(client.run).toHaveBeenCalledTimes(3));
    expect(vi.mocked(client.run).mock.calls[2]?.[1]).toMatchObject({ requestId: expect.any(String) });
    expect(vi.mocked(client.run).mock.calls[2]?.[1]?.requestId).not.toBe(invocation?.requestId);
  });
  it('keeps an explicit-device Pi invocation across response loss, remount and receipt', async () => {
    const task = { id: 'bound-pi', instruction: 'Binding task', assignedTo: aiOwner, status: 'active',
      createdAt: 1, updatedAt: 1, runner: 'pi:pi', deviceId: 'mini-test',
      schedule: { kind: 'interval' as const, intervalSeconds: 60, paused: false } };
    const storage = memoryStorage();
    const storeFor = (webId = owner, pod = podIri) =>
      createTaskRunInvocationStore({ webId, podIri: pod, storage });
    const client = clientFor([task]);
    vi.mocked(client.run).mockRejectedValueOnce(new Error('回执未送达')).mockResolvedValue({
      task, run: { id: 'committed', status: 'queued', createdAt: 2 },
    });
    const first = render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/"
      selectedTaskId={task.id} runInvocationStore={storeFor()} />);
    fireEvent.click(await screen.findByRole('button', { name: '立即运行一次' }));
    await screen.findByRole('alert');
    const pending = vi.mocked(client.run).mock.calls[0]?.[1];
    expect(pending).toMatchObject({ requestId: expect.any(String), requestedAt: expect.any(Number) });
    expect(storage.values.size).toBe(1);
    // Same scope in a fresh mount after a reload must send the same identity.
    first.unmount();
    render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/"
      selectedTaskId={task.id} runInvocationStore={storeFor()} />);
    fireEvent.click(await screen.findByRole('button', { name: '立即运行一次' }));
    await waitFor(() => expect(client.run).toHaveBeenCalledTimes(2));
    expect(client.run).toHaveBeenLastCalledWith(task.id, pending);
    // A successful receipt clears the pending identity before the run list refresh.
    await waitFor(() => expect(storage.values.size).toBe(0));
    fireEvent.click(screen.getByRole('button', { name: '立即运行一次' }));
    await waitFor(() => expect(client.run).toHaveBeenCalledTimes(3));
    expect(vi.mocked(client.run).mock.calls[2]?.[1]?.requestId).toEqual(expect.any(String));
    expect(vi.mocked(client.run).mock.calls[2]?.[1]?.requestId).not.toBe(pending?.requestId);
  });
  it.each([
    ['another Task', 'other-task', 'mini-test', 'committed'],
    ['another device', 'bound-pi', 'other-device', 'committed'],
    ['a missing Run id', 'bound-pi', 'mini-test', ''],
  ])('does not acknowledge a success receipt scoped to %s', async (_label, taskId, deviceId, runId) => {
    const task = { id: 'bound-pi', instruction: 'Binding task', assignedTo: aiOwner, status: 'active',
      createdAt: 1, updatedAt: 1, runner: 'pi:pi', deviceId: 'mini-test',
      schedule: { kind: 'interval' as const, intervalSeconds: 60, paused: false } };
    const storage = memoryStorage();
    const storeFor = () => createTaskRunInvocationStore({ webId: owner, podIri, storage });
    const client = clientFor([task]);
    vi.mocked(client.run).mockResolvedValueOnce({
      task: { ...task, id: taskId, deviceId }, run: { id: runId, status: 'queued', createdAt: 2 },
    } as never).mockResolvedValueOnce({ task, run: { id: 'committed', status: 'queued', createdAt: 2 } });
    render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/"
      selectedTaskId={task.id} runInvocationStore={storeFor()} />);
    const button = await screen.findByRole('button', { name: '立即运行一次' });
    fireEvent.click(button);
    await screen.findByText('运行回执未确认，请稍后重试。');
    const pending = vi.mocked(client.run).mock.calls[0]?.[1];
    // Not an acknowledgement: the exact saved identity is still pending.
    expect(storage.values.size).toBe(1);
    fireEvent.click(button);
    await waitFor(() => expect(client.run).toHaveBeenCalledTimes(2));
    expect(client.run).toHaveBeenLastCalledWith(task.id, pending);
    await waitFor(() => expect(storage.values.size).toBe(0));
  });
  it('isolates pending invocation identity by WebID, Pod, task and target device', async () => {
    const storage = memoryStorage();
    const storeFor = (webId: string, pod: string) => createTaskRunInvocationStore({ webId, podIri: pod, storage });
    const base = storeFor(owner, podIri).getOrCreate('one', 'mini-test');
    expect(storeFor(owner, podIri).getOrCreate('one', 'mini-test')).toEqual(base);
    const distinct = [
      storeFor('https://other.test/me', podIri).getOrCreate('one', 'mini-test'),
      storeFor(owner, 'https://other-pod.test/').getOrCreate('one', 'mini-test'),
      storeFor(owner, podIri).getOrCreate('two', 'mini-test'),
      storeFor(owner, podIri).getOrCreate('one', 'other-device'),
    ];
    expect(new Set([base, ...distinct].map(value => value.requestId)).size).toBe(5);
    // A stale or mismatched acknowledgement clears nothing.
    storeFor(owner, podIri).acknowledge('one', 'mini-test', { ...base, requestId: 'stale' });
    expect(storeFor(owner, podIri).getOrCreate('one', 'mini-test')).toEqual(base);
    // A matching acknowledgement clears exactly its own scope.
    storeFor(owner, podIri).acknowledge('one', 'mini-test', base);
    expect(storeFor(owner, podIri).getOrCreate('one', 'mini-test').requestId).not.toBe(base.requestId);
    expect(storeFor('https://other.test/me', podIri).getOrCreate('one', 'mini-test')).toEqual(distinct[0]);
    expect(storeFor(owner, 'https://other-pod.test/').getOrCreate('one', 'mini-test')).toEqual(distinct[1]);
    expect(storeFor(owner, podIri).getOrCreate('two', 'mini-test')).toEqual(distinct[2]);
    expect(storeFor(owner, podIri).getOrCreate('one', 'other-device')).toEqual(distinct[3]);
  });
  it('lists only valid pending invocations for this exact WebID and Pod and keeps their identity across reopening', () => {
    const key = (...parts: unknown[]) => `xpod.tasks.run-invocation:${JSON.stringify(parts)}`;
    const base = createTaskRunInvocationStore({ webId: owner, podIri, storage: memoryStorage() }).getOrCreate('one', 'mini-test');
    const other = { requestId: 'other-request', requestedAt: 2 };
    const missingKey = key(owner, podIri, 'missing', 'mini-test');
    const storage = memoryStorage({
      [key(owner, podIri, 'one', 'mini-test')]: JSON.stringify(base),
      [key(owner, podIri, 'two', 'other-device')]: JSON.stringify(other),
      [key('https://other.test/me', podIri, 'one', 'mini-test')]: JSON.stringify({ requestId: 'other-webid', requestedAt: 3 }),
      [key(owner, 'https://other-pod.test/', 'one', 'mini-test')]: JSON.stringify({ requestId: 'other-pod', requestedAt: 4 }),
      [key(owner, podIri, '', 'mini-test')]: JSON.stringify({ requestId: 'empty-task', requestedAt: 5 }),
      [key(owner, podIri, 'one', '')]: JSON.stringify({ requestId: 'empty-device', requestedAt: 6 }),
      [key(owner, podIri, 'bad-shape')]: JSON.stringify({ requestId: 'short-tuple', requestedAt: 7 }),
      [key(owner, podIri, 'one', 'mini-test', 'extra')]: JSON.stringify({ requestId: 'long-tuple', requestedAt: 8 }),
      [key(owner, podIri, 'one', 9)]: JSON.stringify({ requestId: 'non-string', requestedAt: 9 }),
      [`${key(owner, podIri, 'one', 'mini-test')}-suffix`]: JSON.stringify({ requestId: 'wrong-key', requestedAt: 10 }),
      [key(owner, podIri, 'corrupt', 'mini-test')]: '{"requestId":"forged"}',
      [key(owner, podIri, 'malformed', 'mini-test')]: 'not json',
      [missingKey]: JSON.stringify({ requestId: 'missing', requestedAt: 11 }),
      'xpod.unrelated': JSON.stringify(base),
    });
    // A key whose entry vanished between enumeration and read is skipped, not minted.
    const getItem = storage.getItem;
    storage.getItem = keyToRead => keyToRead === missingKey ? null : getItem(keyToRead);
    const pending = createTaskRunInvocationStore({ webId: owner, podIri, storage }).listPending();
    expect(pending).toEqual([
      { taskId: 'one', deviceId: 'mini-test', invocation: base },
      { taskId: 'two', deviceId: 'other-device', invocation: other },
    ]);
    // Listing never mutates, removes, or mints entries.
    expect(storage.values.size).toBe(14);
    // Reopening the same scope returns the same old identity.
    expect(createTaskRunInvocationStore({ webId: owner, podIri, storage }).getOrCreate('one', 'mini-test')).toEqual(base);
    expect(storage.values.size).toBe(14);
    // A matching acknowledgement clears exactly one record.
    const reopened = createTaskRunInvocationStore({ webId: owner, podIri, storage });
    reopened.acknowledge('one', 'mini-test', base);
    expect(reopened.listPending()).toEqual([{ taskId: 'two', deviceId: 'other-device', invocation: other }]);
    expect(storage.values.size).toBe(13);
    // Hosts without enumeration cannot list pending identities.
    const noEnumeration = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
    expect(createTaskRunInvocationStore({ webId: owner, podIri, storage: noEnumeration }).listPending()).toEqual([]);
  });
  it('matches only a receipt for the same task, device and a nonempty Run id', () => {
    const receipt = { task: { id: 'one', deviceId: 'mini-test' }, run: { id: 'run-1' } };
    expect(isMatchingTaskRunReceipt('one', 'mini-test', receipt)).toBe(true);
    expect(isMatchingTaskRunReceipt('two', 'mini-test', receipt)).toBe(false);
    expect(isMatchingTaskRunReceipt('one', 'other-device', receipt)).toBe(false);
    expect(isMatchingTaskRunReceipt('one', 'mini-test', { ...receipt, run: { id: '' } })).toBe(false);
    expect(isMatchingTaskRunReceipt('one', 'mini-test', { task: receipt.task })).toBe(false);
    expect(isMatchingTaskRunReceipt('one', 'mini-test', undefined)).toBe(false);
  });
  it('fails closed without sending when persisted invocation storage is malformed or unwritable', async () => {
    const task = { id: 'bound-pi', instruction: 'Binding task', assignedTo: aiOwner, status: 'active',
      createdAt: 1, updatedAt: 1, runner: 'pi:pi', deviceId: 'mini-test',
      schedule: { kind: 'interval' as const, intervalSeconds: 60, paused: false } };
    const malformed = memoryStorage();
    const store = createTaskRunInvocationStore({ webId: owner, podIri, storage: malformed });
    store.getOrCreate(task.id, 'mini-test');
    const [key] = [...malformed.values.keys()];
    malformed.values.set(key!, '{"requestId":"forged"}');
    const client = clientFor([task]);
    render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/"
      selectedTaskId={task.id} runInvocationStore={createTaskRunInvocationStore({ webId: owner, podIri, storage: malformed })} />);
    fireEvent.click(await screen.findByRole('button', { name: '立即运行一次' }));
    await screen.findByRole('alert');
    expect(client.run).not.toHaveBeenCalled();
    // Unwritable storage must not send either, and still stores nothing.
    cleanup();
    const unwritable = { getItem: () => null, setItem: () => { throw new Error('denied'); }, removeItem: () => undefined };
    const unwritableClient = clientFor([task]);
    render(<TasksPanel client={unwritableClient} webId={owner} workspace="https://pod.test/work/"
      selectedTaskId={task.id} runInvocationStore={createTaskRunInvocationStore({ webId: owner, podIri, storage: unwritable })} />);
    fireEvent.click(await screen.findByRole('button', { name: '立即运行一次' }));
    await screen.findByRole('alert');
    expect(unwritableClient.run).not.toHaveBeenCalled();
  });
  it('keeps the in-view fallback for an explicit-device Task without a persistent adapter', async () => {
    const task = { id: 'bound-pi', instruction: 'Binding task', assignedTo: aiOwner, status: 'active',
      createdAt: 1, updatedAt: 1, runner: 'pi:pi', deviceId: 'mini-test',
      schedule: { kind: 'interval' as const, intervalSeconds: 60, paused: false } };
    const client = clientFor([task]);
    vi.mocked(client.run).mockRejectedValueOnce(new Error('回执未送达')).mockResolvedValue({
      task, run: { id: 'committed', status: 'queued', createdAt: 2 },
    });
    render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" selectedTaskId={task.id} />);
    const button = await screen.findByRole('button', { name: '立即运行一次' });
    fireEvent.click(button);
    await screen.findByRole('alert');
    fireEvent.click(button);
    await waitFor(() => expect(client.run).toHaveBeenCalledTimes(2));
    expect(vi.mocked(client.run).mock.calls[1]?.[1]).toEqual(vi.mocked(client.run).mock.calls[0]?.[1]);
  });
  it('hands a device-bound Task to the host callback with the exact persisted invocation and never client.run', async () => {
    const task = { id: 'bound-acp', instruction: 'Binding task', assignedTo: aiOwner, status: 'active',
      createdAt: 1, updatedAt: 1, runner: 'acp:claude', deviceId: 'mini-test',
      schedule: { kind: 'interval' as const, intervalSeconds: 60, paused: false } };
    const storage = memoryStorage();
    const store = createTaskRunInvocationStore({ webId: owner, podIri, storage });
    const client = clientFor([task]);
    const runBoundTask = vi.fn(async ({ invocation }: { invocation: unknown }) => ({
      task, run: { id: 'committed', status: 'queued', createdAt: 2 },
    }));
    render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" selectedTaskId={task.id}
      runInvocationStore={store} runBoundTask={runBoundTask} />);
    fireEvent.click(await screen.findByRole('button', { name: '立即运行一次' }));
    await waitFor(() => expect(runBoundTask).toHaveBeenCalledTimes(1));
    const [request] = runBoundTask.mock.calls[0] as unknown as [{ task: { id: string; deviceId: string; runner: string }; invocation: unknown }];
    expect(request).toEqual({
      task: { id: task.id, deviceId: 'mini-test', runner: 'acp:claude' },
      invocation: expect.objectContaining({ requestId: expect.any(String), requestedAt: expect.any(Number) }),
    });
    expect(client.run).not.toHaveBeenCalled();
    await waitFor(() => expect(storage.values.size).toBe(0));
  });
  it('keeps the host-bound pending identity across a failed dispatch and a fresh mount', async () => {
    const task = { id: 'bound-acp', instruction: 'Binding task', assignedTo: aiOwner, status: 'active',
      createdAt: 1, updatedAt: 1, runner: 'acp:claude', deviceId: 'mini-test',
      schedule: { kind: 'interval' as const, intervalSeconds: 60, paused: false } };
    const storage = memoryStorage();
    const client = clientFor([task]);
    const runBoundTask = vi.fn()
      .mockRejectedValueOnce(new Error('暂时无法连接任务绑定的执行设备，请稍后重试。'))
      .mockResolvedValueOnce({ task, run: { id: 'committed', status: 'queued', createdAt: 2 } });
    const first = render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" selectedTaskId={task.id}
      runInvocationStore={createTaskRunInvocationStore({ webId: owner, podIri, storage })} runBoundTask={runBoundTask} />);
    fireEvent.click(await screen.findByRole('button', { name: '立即运行一次' }));
    await screen.findByText('暂时无法连接任务绑定的执行设备，请稍后重试。');
    const pending = (runBoundTask.mock.calls[0] as unknown as [{ invocation: unknown }])[0].invocation;
    expect(storage.values.size).toBe(1);
    first.unmount();
    render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" selectedTaskId={task.id}
      runInvocationStore={createTaskRunInvocationStore({ webId: owner, podIri, storage })} runBoundTask={runBoundTask} />);
    fireEvent.click(await screen.findByRole('button', { name: '立即运行一次' }));
    await waitFor(() => expect(runBoundTask).toHaveBeenCalledTimes(2));
    expect((runBoundTask.mock.calls[1] as unknown as [{ invocation: unknown }])[0].invocation).toEqual(pending);
    await waitFor(() => expect(storage.values.size).toBe(0));
  });
  it('leaves unassigned and foreign-host Tasks on client.run even when the host callback exists', async () => {
    const unassigned = { id: 'plain', instruction: 'Plain task', assignedTo: aiOwner, status: 'active',
      createdAt: 1, updatedAt: 1, runner: 'acp:claude',
      schedule: { kind: 'interval' as const, intervalSeconds: 60, paused: false } };
    const client = clientFor([unassigned]);
    vi.mocked(client.run).mockResolvedValue({ task: unassigned, run: { id: 'run', status: 'queued', createdAt: 2 } } as never);
    const runBoundTask = vi.fn();
    render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" selectedTaskId={unassigned.id}
      runBoundTask={runBoundTask} />);
    fireEvent.click(await screen.findByRole('button', { name: '立即运行一次' }));
    await waitFor(() => expect(client.run).toHaveBeenCalledWith('plain', expect.objectContaining({ requestId: expect.any(String) })));
    expect(runBoundTask).not.toHaveBeenCalled();
  });
  it('disables run-once and pause for an ended scheduled task', async () => {
    const task = { id: 'done', instruction: 'Done task', assignedTo: aiOwner, status: 'completed', createdAt: 1, updatedAt: 1, schedule: { kind: 'cron' as const, cron: '0 8 * * *' } };
    render(<TasksPanel client={clientFor([task])} webId={owner} workspace="https://pod.test/work/" selectedTaskId="done" />);
    await screen.findByRole('heading', { name: 'Done task' });
    expect((screen.getByRole('button', { name: '立即运行一次' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '暂停后续运行' }) as HTMLButtonElement).disabled).toBe(true);
  });
  it('never renders a supplied runner identity in the list or detail', async () => {
    const task = { id: 'r1', instruction: 'Agent work', assignedTo: aiOwner, status: 'active', createdAt: 1, updatedAt: 1, runner: 'pi:pi', schedule: { kind: 'cron' as const, cron: '0 8 * * *' } } as unknown as TaskSummary;
    const { container } = render(<TasksPanel client={clientFor([task])} webId={owner} workspace="https://pod.test/work/" selectedTaskId="r1" />);
    await screen.findByRole('heading', { name: 'Agent work' });
    expect(container.textContent).not.toContain('pi:pi');
  });
});

describe('saved device-bound manual outbox', () => {
  const aiOwner = 'https://pod.test/ai';
  const boundTask = (overrides: Partial<TaskSummary> = {}): TaskSummary => ({
    id: 'bound-outbox', instruction: 'Outbox work', assignedTo: aiOwner, status: 'active',
    createdAt: 1, updatedAt: 1, runner: 'acp:claude', deviceId: 'mini-test',
    schedule: { kind: 'interval', intervalSeconds: 60, paused: false }, ...overrides,
  } as TaskSummary);
  const saved = { requestId: 'saved-request', requestedAt: 1_700_000_100 };

  it('shows 待送达 on the Task when the host conclusively parks the invocation', async () => {
    const task = boundTask();
    const client = clientFor([task]);
    const runBoundTask = vi.fn(async () => ({ status: 'pending' as const }));
    const onPendingBoundTaskRun = vi.fn();
    render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" selectedTaskId={task.id}
      runInvocationStore={createTaskRunInvocationStore({ webId: owner, podIri, storage: memoryStorage() })}
      runBoundTask={runBoundTask} onPendingBoundTaskRun={onPendingBoundTaskRun} />);
    fireEvent.click(await screen.findByRole('button', { name: '立即运行一次' }));
    await waitFor(() => expect(runBoundTask).toHaveBeenCalledTimes(1));
    expect((await screen.findAllByText('待送达')).length).toBeGreaterThan(0);
    expect(onPendingBoundTaskRun).toHaveBeenCalledWith({
      taskId: task.id, deviceId: 'mini-test',
      invocation: expect.objectContaining({ requestId: expect.any(String), requestedAt: expect.any(Number) }),
    });
    // No Run is invented and the legacy run path is untouched.
    expect(client.run).not.toHaveBeenCalled();
  });

  it('shows recovered pending entries even when another Task is selected', async () => {
    const pendingTask = boundTask({ id: 'pending-task', instruction: 'Pending task' });
    const focused = boundTask({ id: 'focused-task', instruction: 'Focused task' });
    const client = clientFor([pendingTask, focused]);
    render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" selectedTaskId={focused.id}
      runBoundTask={vi.fn()} pendingBoundTaskRuns={[{ taskId: pendingTask.id, deviceId: 'mini-test', invocation: saved }]} />);
    await screen.findByRole('heading', { name: 'Focused task' });
    // The pending Task is not selected, but its 待送达 still appears in the list.
    expect(screen.getAllByText('待送达').length).toBeGreaterThan(0);
    // The focused Task itself keeps its own status.
    expect(screen.getByRole('heading', { name: 'Focused task' })).toBeTruthy();
  });

  it('clears a pending marker when the host no longer reports this device as offline', async () => {
    const task = boundTask();
    const client = clientFor([task]);
    const runBoundTask = vi.fn();
    const view = render(<TasksPanel client={client} webId={owner} workspace={podIri} selectedTaskId={task.id}
      runBoundTask={runBoundTask} pendingBoundTaskRuns={[{ taskId: task.id, deviceId: 'mini-test', invocation: saved }]} />);
    await screen.findByRole('heading', { name: 'Outbox work' });
    expect(screen.getAllByText('待送达').length).toBeGreaterThan(0);
    view.rerender(<TasksPanel client={client} webId={owner} workspace={podIri} selectedTaskId={task.id}
      runBoundTask={runBoundTask} pendingBoundTaskRuns={[]} />);
    await waitFor(() => expect(screen.queryAllByText('待送达')).toHaveLength(0));
    expect(runBoundTask).not.toHaveBeenCalled();
  });

  it('clears 待送达 only for the exact accepted Task, device and Run, keeping selection', async () => {
    const task = boundTask();
    const other = boundTask({ id: 'other-bound', instruction: 'Other bound' });
    const client = clientFor([task, other]);
    const pending = [{ taskId: task.id, deviceId: 'mini-test', invocation: saved }];
    const run = { id: 'accepted-run', status: 'queued', deliveryState: 'accepted' as const, createdAt: 3 };
    const view = render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" selectedTaskId={other.id}
      runInvocationStore={createTaskRunInvocationStore({ webId: owner, podIri, storage: memoryStorage() })}
      runBoundTask={vi.fn()} pendingBoundTaskRuns={pending} />);
    await screen.findByRole('heading', { name: 'Other bound' });
    expect(screen.getAllByText('待送达').length).toBeGreaterThan(0);
    // An accepted notice for a different Task must not clear it.
    view.rerender(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" selectedTaskId={other.id}
      runInvocationStore={createTaskRunInvocationStore({ webId: owner, podIri, storage: memoryStorage() })}
      runBoundTask={vi.fn()} pendingBoundTaskRuns={pending}
      acceptedBoundTaskRun={{ task: { ...task, id: 'not-this-one' }, run, token: 1 }} />);
    expect(screen.getAllByText('待送达').length).toBeGreaterThan(0);
    // The exact accepted notice clears it without moving the user's selection.
    view.rerender(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" selectedTaskId={other.id}
      runInvocationStore={createTaskRunInvocationStore({ webId: owner, podIri, storage: memoryStorage() })}
      runBoundTask={vi.fn()} pendingBoundTaskRuns={[]}
      acceptedBoundTaskRun={{ task, run, token: 2 }} />);
    await waitFor(() => expect(screen.queryByText('待送达')).toBeNull());
    expect(screen.getByRole('heading', { name: 'Other bound' })).toBeTruthy();
    expect(client.list).toHaveBeenCalledTimes(1);
  });

  it('keeps the projection-independent 待送达 after a failed acceptance but not after a confirmed one', async () => {
    const task = boundTask();
    const client = clientFor([task]);
    const storage = memoryStorage();
    const runBoundTask = vi.fn()
      .mockResolvedValueOnce({ status: 'pending' as const })
      .mockResolvedValueOnce({ task, run: { id: 'accepted', status: 'queued', deliveryState: 'accepted' as const, createdAt: 4 } });
    render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" selectedTaskId={task.id}
      runInvocationStore={createTaskRunInvocationStore({ webId: owner, podIri, storage })}
      runBoundTask={runBoundTask} />);
    fireEvent.click(await screen.findByRole('button', { name: '立即运行一次' }));
    await waitFor(() => expect(screen.getAllByText('待送达').length).toBeGreaterThan(0));
    expect(storage.values.size).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: '立即运行一次' }));
    await waitFor(() => expect(runBoundTask).toHaveBeenCalledTimes(2));
    // The second attempt reuses the exact saved identity.
    expect((runBoundTask.mock.calls[1] as unknown as [{ invocation: unknown }])[0].invocation)
      .toEqual((runBoundTask.mock.calls[0] as unknown as [{ invocation: unknown }])[0].invocation);
    await waitFor(() => expect(screen.queryByText('待送达')).toBeNull());
    expect(storage.values.size).toBe(0);
  });

  it('refuses a pending outcome from a host that cannot prove the exact binding', async () => {
    // A host returning the legacy receipt shape keeps working; only an explicit
    // 'pending' status is treated as a parked invocation.
    const task = boundTask();
    const client = clientFor([task]);
    const runBoundTask = vi.fn(async () => ({ task, run: { id: 'committed', status: 'queued', createdAt: 5 } }));
    render(<TasksPanel client={client} webId={owner} workspace="https://pod.test/work/" selectedTaskId={task.id}
      runInvocationStore={createTaskRunInvocationStore({ webId: owner, podIri, storage: memoryStorage() })}
      runBoundTask={runBoundTask} />);
    fireEvent.click(await screen.findByRole('button', { name: '立即运行一次' }));
    await waitFor(() => expect(runBoundTask).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByText('待送达')).toBeNull());
  });
});
