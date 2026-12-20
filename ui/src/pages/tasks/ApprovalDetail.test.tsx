import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ApprovalDetail } from './ApprovalDetail';

const webId = 'https://id.example/alice#me';
const podIri = 'https://pod.example/alice/';
const runId = 'task/t/2026/11/26/runs.ttl#run-1';
const approvalId = 'a'.repeat(64);

function runtimeFor(response: Response) {
  const fetch = vi.fn(async () => response);
  return { runtime: { webId, currentPod: { webId, podUrl: podIri }, fetch } as never, fetch };
}

afterEach(cleanup);

it('shows the full request from the execution device with its fixed notes', async () => {
  const { runtime, fetch } = runtimeFor(new Response(JSON.stringify({ detail: {
    operation: { kind: 'execute', title: 'bash' },
    command: { line: 'git push origin main', cwd: 'src' },
    files: [{ path: 'src/a.ts', outside: false }, { path: '/etc/hosts', outside: true }],
    changes: [{ path: 'src/a.ts', diff: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b', truncated: { totalLines: 900 } }],
    reason: 'Publish the fix',
    scope: { workspace: 'outside', limits: [ 'network', 'git-write', 'vendor-private' ] },
    outerSandbox: true,
    unexpected: 'ignored-field',
  } }), { status: 200 }));
  render(<ApprovalDetail runtime={runtime} webId={webId} podIri={podIri} runId={runId} approvalId={approvalId} />);
  fireEvent.click(screen.getByRole('button', { name: '查看详细申请' }));
  await waitFor(() => expect(screen.getByText('git push origin main')).toBeTruthy());
  expect(fetch).toHaveBeenCalledWith(
    new URL(`/v1/runs/${encodeURIComponent(runId)}/approvals/${approvalId}/detail`, window.location.origin),
    expect.objectContaining({ method: 'GET', headers: { 'X-Xpod-Pod-Url': podIri }, cache: 'no-store', credentials: 'omit' }),
  );
  expect(screen.getByText('execute · bash')).toBeTruthy();
  expect(screen.getByText('目录：src')).toBeTruthy();
  expect(screen.getByText('/etc/hosts')).toBeTruthy();
  expect(screen.getAllByText('工作区外')).toHaveLength(1);
  expect(screen.getByText('已截断，共 900 行')).toBeTruthy();
  expect(screen.getByText('原因（执行器自述，未核实）')).toBeTruthy();
  expect(screen.getByText('Publish the fix')).toBeTruthy();
  for (const label of [ '涉及工作区外', '联网', 'git 写操作' ]) expect(screen.getByText(label)).toBeTruthy();
  expect(screen.queryByText('vendor-private')).toBeNull();
  expect(screen.queryByText('ignored-field')).toBeNull();
  expect(screen.getByText('外层系统沙箱仍然有效：即使批准，也只能在沙箱允许的范围内执行。')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '收起' }));
  expect(screen.queryByText('git push origin main')).toBeNull();
});

it('says the executor is not in a certified sandbox when it is not', async () => {
  const { runtime } = runtimeFor(new Response(JSON.stringify({ detail: {
    operation: {}, files: [], changes: [], scope: { workspace: 'inside', limits: [] }, outerSandbox: false,
  } }), { status: 200 }));
  render(<ApprovalDetail runtime={runtime} webId={webId} podIri={podIri} runId={runId} approvalId={approvalId} />);
  fireEvent.click(screen.getByRole('button', { name: '查看详细申请' }));
  await waitFor(() => expect(screen.getByText('该执行器未在已认证沙箱中运行。')).toBeTruthy());
  expect(screen.getByText('工作区内')).toBeTruthy();
});

it('points to the execution device when this device is refused', async () => {
  const { runtime } = runtimeFor(new Response(JSON.stringify({ error: 'Select the Pod with a local Solid session' }), { status: 403 }));
  render(<ApprovalDetail runtime={runtime} webId={webId} podIri={podIri} runId={runId} approvalId={approvalId} />);
  fireEvent.click(screen.getByRole('button', { name: '查看详细申请' }));
  await waitFor(() => expect(screen.getByText('详情只保存在执行设备上，请在该设备的桌面 Xpod 打开此任务查看。')).toBeTruthy());
});

it('says the detail is gone once the device no longer holds it', async () => {
  const { runtime } = runtimeFor(new Response(JSON.stringify({ error: 'Approval detail unavailable' }), { status: 404 }));
  render(<ApprovalDetail runtime={runtime} webId={webId} podIri={podIri} runId={runId} approvalId={approvalId} />);
  fireEvent.click(screen.getByRole('button', { name: '查看详细申请' }));
  await waitFor(() => expect(screen.getByText('此申请的详情已不在执行设备上，可能已处理或过期。')).toBeTruthy());
});
