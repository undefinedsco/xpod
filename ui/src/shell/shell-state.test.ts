import { describe, expect, it, vi } from 'vitest';
import { decideApproval, isActionableApproval, isDeviceApprovalAttention, projectShellState, markActivitiesRead, readShellSnapshot } from './shell-state';

describe('shell attention projection', () => {
  it('keeps unresolved requests separate from read activity and matches inbox by exact IRI', () => {
    const snapshot = projectShellState({ approvals: [{ id: 'https://pod/.data/approvals/a#1', status: 'pending', toolName: '读取文件', risk: 'low' }], inbox: [{ id: 'i', object: 'https://pod/.data/approvals/a#1', createdAt: new Date() }], runs: [], tasks: [] });
    expect(snapshot.attention).toHaveLength(1);
    expect(snapshot.inbox[0].approvalId).toBe(snapshot.attention[0].approvalId);
    expect(markActivitiesRead(snapshot).attention).toEqual(snapshot.attention);
  });
  it('removes resolved and expired requests, retaining failed and waiting runs', () => {
    expect(isActionableApproval({ status: 'approved' })).toBe(false);
    expect(isActionableApproval({ status: 'pending', expiresAt: new Date(0) })).toBe(false);
    const snapshot = projectShellState({ approvals: [], inbox: [], tasks: [], runs: [{ id: 'r1', status: 'failed' }, { id: 'r2', status: 'waiting_input' }, { id: 'r3', status: 'running' }] });
    expect(snapshot.attention.map(item => item.id)).toEqual(['r1', 'r2']);
    expect(snapshot.inProgress.map(item => item.id)).toEqual(['r3']);
  });
});

const decision = vi.hoisted(() => vi.fn());
vi.mock('../../../src/shared/pod-approval-decision', () => ({ decideApprovalRequest: decision }));
it('uses the shared conditional decision helper and surfaces conflicts without retrying', async () => {
  const fetcher = vi.fn();
  const isCurrent = () => true;
  decision.mockResolvedValueOnce({ status: 'decided' });
  await decideApproval(fetcher, 'https://pod/approval', 'https://pod/profile#me', 'approved', isCurrent);
  expect(decision).toHaveBeenLastCalledWith({ approval: 'https://pod/approval', decisionBy: 'https://pod/profile#me', decision: 'approved', authenticatedFetch: fetcher, isCurrent });
  decision.mockResolvedValueOnce({ status: 'conflict' });
  await expect(decideApproval(fetcher, 'https://pod/approval', 'https://pod/profile#me', 'rejected')).rejects.toThrow('其他入口');
  expect(decision).toHaveBeenCalledTimes(2);
});
it('links runtime approvals back to the waiting run and inbox requests back to their envelope', () => {
  const approval = { id: 'https://pod/approval', thread: 'https://pod/thread', toolCallId: 'call-1', status: 'pending' };
  const run = { id: 'https://pod/run', thread: approval.thread, status: 'waiting_input', metadata: { waitingTool: { requestId: 'call-1' } } };
  const snapshot = projectShellState({ approvals: [approval], runs: [run], tasks: [], inbox: [] });
  expect(snapshot.attention[0].thread).toBe(approval.thread);
  expect(snapshot.attention[0].run).toBe(run.id);
  expect(snapshot.attention[0].href).toBe('/tasks?run=https%3A%2F%2Fpod%2Frun&approval=https%3A%2F%2Fpod%2Fapproval');
  const withInbox = projectShellState({ approvals: [approval], runs: [run], tasks: [], inbox: [{ id: 'i', object: approval.id, createdAt: new Date() }] });
  expect(withInbox.attention[0].run).toBe(run.id);
  expect(withInbox.attention[0].href).toBe('/inbox?approval=https%3A%2F%2Fpod%2Fapproval');
});

it('reconstructs continuation from the exact durable checkpoint without reusing older approvals', () => {
  const run = { id: 'run', thread: 'thread', status: 'waiting_input', metadata: { waitingTool: { requestId: 'current-call' } } };
  const approvals = [{ id: 'old', thread: 'thread', toolCallId: 'older-call', status: 'approved' }, { id: 'current', thread: 'thread', toolCallId: 'current-call', status: 'rejected' }];
  const snapshot = projectShellState({ approvals, runs: [run], tasks: [], inbox: [] });
  expect(snapshot.attention).toHaveLength(1);
  expect(snapshot.attention[0]).toMatchObject({ kind: 'run', run: 'run', resumeApproval: 'current' });
  const withoutCheckpoint = projectShellState({ approvals, runs: [{ ...run, metadata: undefined }], tasks: [], inbox: [] });
  expect(withoutCheckpoint.attention[0].resumeApproval).toBeUndefined();
});
it.each(['cancelled', 'completed', 'failed'])('hides only the pending approval matching a %s run checkpoint', status => {
  const cancelledApproval = { id: 'approval-cancelled', thread: 'shared-thread', toolCallId: 'cancelled-call', status: 'pending' };
  const stillWaiting = { id: 'approval-waiting', thread: 'shared-thread', toolCallId: 'live-call', status: 'pending' };
  const standalone = { id: 'approval-standalone', thread: 'shared-thread', toolCallId: 'unrelated-call', status: 'pending' };
  const approvals = [cancelledApproval, stillWaiting, standalone];
  const runs = [
    { id: 'terminal-run', thread: 'shared-thread', status, metadata: { waitingTool: { requestId: 'cancelled-call' } } },
    { id: 'waiting-run', thread: 'shared-thread', status: 'waiting_input', metadata: { waitingTool: { requestId: 'live-call' } } },
  ];
  const inbox = [{ id: 'message', object: cancelledApproval.id, createdAt: new Date() }];
  const snapshot = projectShellState({ approvals, runs, inbox, tasks: [] });
  expect(snapshot.attention.filter(item => item.kind === 'approval').map(item => item.id)).toEqual(['approval-waiting', 'approval-standalone']);
  expect(snapshot.inbox).toHaveLength(1);
  expect(snapshot.inbox[0].approvalId).toBeUndefined();
  expect(approvals.map(item => item.status)).toEqual(['pending', 'pending', 'pending']);
});
it('does not hide an approval from another thread or an unidentifiable terminal checkpoint', () => {
  const approvals = [{ id: 'approval', thread: 'current-thread', toolCallId: 'call', status: 'pending' }];
  const runs = [
    { id: 'other-thread-run', thread: 'different-thread', status: 'cancelled', metadata: { waitingTool: { requestId: 'call' } } },
    { id: 'unidentified-run', thread: 'current-thread', status: 'completed' },
  ];
  const snapshot = projectShellState({ approvals, runs, inbox: [], tasks: [] });
  expect(snapshot.attention.map(item => item.id)).toEqual(['approval']);
});

it('preserves a pending approval when a reused checkpoint also belongs to an active run', () => {
  const approvals = [{ id: 'approval', thread: 'thread', toolCallId: 'call', status: 'pending' }];
  const runs = [
    { id: 'old-run', thread: 'thread', status: 'cancelled', metadata: { waitingTool: { requestId: 'call' } } },
    { id: 'current-run', thread: 'thread', status: 'waiting_input', metadata: { waitingTool: { requestId: 'call' } } },
  ];
  const snapshot = projectShellState({ approvals, runs, inbox: [], tasks: [] });
  expect(snapshot.attention.find(item => item.approvalId === 'approval')?.run).toBe('current-run');
});

interface TestRun { id: string; thread: string; status: string; metadata: unknown }
const deviceRun = {
  id: 'https://pod/.data/task/t/2026/11/26/runs.ttl#run-1',
  thread: 'https://pod/.data/task/t/index.ttl#thread',
  status: 'waiting_input',
  metadata: {
    xpodRunProjection: { version: 0, digest: '0'.repeat(64), deviceId: 'device-1', attemptId: 'attempt-current' },
    xpodRunApprovalDelivery: {
      version: 1, deviceId: 'device-1', attemptId: 'attempt-current',
      bindings: { 'native-call-1': 'https://pod/.data/approvals/2026/11/26.ttl#approval-1' },
      receipts: {},
    },
  },
};
const deviceApproval = {
  id: 'https://pod/.data/approvals/2026/11/26.ttl#approval-1',
  thread: deviceRun.thread,
  toolCallId: 'native-call-1',
  toolName: 'request_approval',
  status: 'pending',
  risk: 'high',
};
function deviceSnapshot(overrides: { approval?: typeof deviceApproval; run?: TestRun; runs?: TestRun[] } = {}) {
  return projectShellState({ approvals: [overrides.approval ?? deviceApproval], runs: overrides.runs ?? [overrides.run ?? deviceRun], tasks: [], inbox: [] });
}

describe('device-owned Pi/ACP approval projection', () => {
  it('associates a pending approval by current device+attempt, exact Approval IRI and native toolCallId', () => {
    const snapshot = deviceSnapshot();
    const item = snapshot.attention.find(row => row.kind === 'approval');
    expect(item).toMatchObject({
      id: deviceApproval.id,
      approvalId: deviceApproval.id,
      run: deviceRun.id,
      thread: deviceRun.thread,
      kind: 'approval',
      deviceApproval: true,
    });
    expect(item?.resumeApproval).toBeUndefined();
    expect(item?.href).toBe(`/tasks?run=${encodeURIComponent(deviceRun.id)}&approval=${encodeURIComponent(deviceApproval.id)}`);
    expect(snapshot.attention.find(row => row.kind === 'run')).toMatchObject({ id: deviceRun.id, title: '运行在等你确认' });
  });

  it('accepts the ORM object column as a JSON string without changing association', () => {
    const stringRun = { ...deviceRun, metadata: JSON.stringify(deviceRun.metadata) };
    const snapshot = deviceSnapshot({ run: stringRun });
    expect(snapshot.attention.find(row => row.kind === 'approval')).toMatchObject({ run: deviceRun.id, deviceApproval: true });
  });

  it('marks a persisted decision as waiting for device reconciliation and keeps the Tasks recovery pointer', () => {
    const snapshot = deviceSnapshot({ approval: { ...deviceApproval, status: 'approved' } });
    expect(snapshot.attention).toHaveLength(1);
    expect(snapshot.attention[0]).toMatchObject({
      id: deviceRun.id,
      run: deviceRun.id,
      resumeApproval: deviceApproval.id,
      deviceApproval: true,
      deviceApprovalDecision: 'approved',
      title: '审批已保存，等待设备处理',
    });
  });

  it('represents the current device delivery receipt once the decision was delivered', () => {
    const run = {
      ...deviceRun,
      metadata: {
        ...deviceRun.metadata,
        xpodRunApprovalDelivery: {
          ...deviceRun.metadata.xpodRunApprovalDelivery,
          receipts: { 'native-call-1': { approval: deviceApproval.id, status: 'delivered', at: 1720000000000 } },
        },
      },
    };
    const snapshot = deviceSnapshot({ approval: { ...deviceApproval, status: 'approved' }, run });
    expect(snapshot.attention[0]).toMatchObject({
      resumeApproval: deviceApproval.id,
      deviceApproval: true,
      deviceApprovalReceipt: { approvalId: deviceApproval.id, status: 'delivered', at: 1720000000000 },
      title: '审批已送达设备，等待设备继续',
    });
  });

  it('never attaches an approval from a replaced attempt or a foreign thread', () => {
    const replaced = {
      ...deviceRun,
      metadata: {
        ...deviceRun.metadata,
        xpodRunApprovalDelivery: { ...deviceRun.metadata.xpodRunApprovalDelivery, attemptId: 'attempt-stale' },
      },
    };
    // The stale marker still owns the Approval, so the legacy waitingTool path
    // cannot re-attach it even when the Run happens to carry that field too.
    const staleRun = { ...replaced, metadata: { ...replaced.metadata, waitingTool: { requestId: 'native-call-1' } } };
    const stale = deviceSnapshot({ run: staleRun });
    expect(stale.attention.find(item => item.kind === 'approval')).toMatchObject({ id: deviceApproval.id });
    expect(stale.attention.find(item => item.kind === 'approval')?.run).toBeUndefined();
    const staleApproval = stale.attention.find(item => item.kind === 'approval');
    expect(staleApproval && isDeviceApprovalAttention(staleApproval)).toBe(false);
    expect(stale.attention.find(item => item.kind === 'run')).toMatchObject({ title: '运行在等你确认' });
    expect(stale.attention.find(item => item.kind === 'run')?.resumeApproval).toBeUndefined();
    // Stale marker + a decided legacy waitingTool approval must still not become a recovery action.
    const decidedLegacy = { id: 'https://pod/legacy-approval#1', thread: deviceRun.thread, toolCallId: 'native-call-1', status: 'approved' };
    const staleWithDecision = projectShellState({ approvals: [decidedLegacy], runs: [staleRun], tasks: [], inbox: [] });
    expect(staleWithDecision.attention.find(item => item.kind === 'run')?.resumeApproval).toBeUndefined();

    const foreign = deviceSnapshot({ approval: { ...deviceApproval, thread: 'https://pod/.data/task/other/index.ttl#thread' } });
    expect(foreign.attention.find(item => item.kind === 'approval')?.run).toBeUndefined();
    const foreignApproval = foreign.attention.find(item => item.kind === 'approval');
    expect(foreignApproval && isDeviceApprovalAttention(foreignApproval)).toBe(false);
  });

  it('keeps a bound request device-owned even when its Run is not currently waiting', () => {
    // `deviceOwned` is decided by the binding, not by the Run's transient status;
    // otherwise a non-waiting projection could route the decision to `/resume`.
    const running = { ...deviceRun, status: 'running' };
    const snapshot = deviceSnapshot({ run: running });
    const item = snapshot.attention.find(row => row.kind === 'approval');
    expect(item?.run).toBeUndefined();
    expect(item && isDeviceApprovalAttention(item)).toBe(true);
  });

  it('does not treat a shared toolCallId with a different bound Approval IRI as the same checkpoint', () => {
    const wrongIri = deviceSnapshot({ approval: { ...deviceApproval, id: 'https://pod/.data/approvals/2026/11/26.ttl#approval-2' } });
    expect(wrongIri.attention.find(item => item.kind === 'approval')?.run).toBeUndefined();
    const wrongNative = deviceSnapshot({ approval: { ...deviceApproval, toolCallId: 'native-call-2' } });
    expect(wrongNative.attention.find(item => item.kind === 'approval')?.run).toBeUndefined();
  });

  it('keeps legacy waitingTool matching and its recovery pointer intact alongside device rows', () => {
    const legacyApproval = { id: 'https://pod/approval-legacy', thread: 'https://pod/thread-legacy', toolCallId: 'legacy-call', status: 'approved' };
    const legacyRun = { id: 'https://pod/run-legacy', thread: 'https://pod/thread-legacy', status: 'waiting_input', metadata: { waitingTool: { requestId: 'legacy-call' } } };
    const snapshot = projectShellState({ approvals: [deviceApproval, legacyApproval], runs: [deviceRun, legacyRun], tasks: [], inbox: [] });
    expect(snapshot.attention.find(item => item.id === deviceRun.id)?.resumeApproval).toBeUndefined();
    expect(snapshot.attention.find(item => item.id === legacyRun.id)).toMatchObject({ resumeApproval: legacyApproval.id });
    const legacyRow = snapshot.attention.find(item => item.id === legacyRun.id);
    expect(legacyRow && isDeviceApprovalAttention(legacyRow)).toBe(false);
  });
});

it('reads the ORM-hydrated Run metadata and canonicalizes linked Thread IRIs', async () => {
  const approvalIri = 'https://pod.test/.data/approvals/2026/11/26.ttl#approval-1';
  const run = {
    id: 'task/t/2026/11/26/runs.ttl#run-1',
    thread: 'https://pod.test/.data/task/t/index.ttl#thread',
    status: 'waiting_input',
    metadata: {
      xpodRunProjection: { version: 0, digest: '0'.repeat(64), deviceId: 'device-1', attemptId: 'attempt-current' },
      xpodRunApprovalDelivery: {
        version: 1, deviceId: 'device-1', attemptId: 'attempt-current',
        bindings: { 'native-call-1': approvalIri }, receipts: {},
      },
    },
  };
  const approval = { id: '2026/11/26.ttl#approval-1', thread: 'https://pod.test/.data/task/t/index.ttl#thread', toolCallId: 'native-call-1', toolName: 'request_approval', status: 'pending' };
  const rows: Record<string, unknown[]> = { approval: [approval], inbox_notification: [], run: [run], task: [] };
  const db = {
    select: () => ({ from: (resource: { config: { name: string } }) => Promise.resolve(rows[resource.config.name]) }),
    resolveRowIri: (resource: { config: { name: string } }, row: { id: string }) => resource.config.name === 'approval'
      ? `https://pod.test/.data/approvals/${row.id}`
      : `https://pod.test/.data/${row.id}`,
    getDialect: () => ({ getPodUrl: () => 'https://pod.test/' }),
  };
  const snapshot = await readShellSnapshot(db as never);
  const item = snapshot.attention.find(row => row.kind === 'approval');
  expect(item).toMatchObject({
    id: 'https://pod.test/.data/approvals/2026/11/26.ttl#approval-1',
    run: 'https://pod.test/.data/task/t/2026/11/26/runs.ttl#run-1',
    // Same shape the Tasks API projects, so TasksPage's exact-thread selection matches.
    thread: 'task/t/index.ttl#thread',
    deviceApproval: true,
    // The execution device's own identifiers, to ask it for the private detail.
    deviceApprovalId: 'native-call-1',
    deviceRunId: 'task/t/2026/11/26/runs.ttl#run-1',
  });
});
