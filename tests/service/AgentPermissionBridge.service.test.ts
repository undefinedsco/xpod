import { expect, it, vi } from 'vitest';
import { OWNER_PERMISSION_WAIT_MS, type AcpPermissionRequest } from '../../src/api/chatkit/runtime/AcpAgentRuntime';
import { createAgentPermissionBridge } from '../../src/api/runs/AgentPermissionBridge';
import type { ApprovalJudge } from '../../src/api/runs/ApprovalJudge';
import type { ApprovalDelegation } from '../../src/api/runs/DelegatedApproval';
import type { ApprovalDetailStore } from '../../src/api/runs/ApprovalDetailStore';
import type { ApprovedApprovalRecord, LocalPendingApproval } from '../../src/api/runs/PiDurableToolRecovery';
import type { RunApprovalSource } from '../../src/api/runs/RunApprovalDelivery';

const allow = { optionId: 'fixture-once', kind: 'allow_once', name: 'Allow once' } as const;
const request: AcpPermissionRequest = {
  sessionId: 'private-session', requestId: 'private-request',
  toolCall: { toolCallId: 'private-call', kind: 'execute', title: 'private-title', rawInput: ['private-argument'] },
  options: [{ optionId: 'fixture-always', kind: 'allow_always', name: 'Allow always' }, allow],
};

function fixture(approvalMs = 2_000, withDetail = false) {
  const details = new Map<string, Parameters<ApprovalDetailStore['put']>[0]>();
  const store = {
    put: vi.fn((record: Parameters<ApprovalDetailStore['put']>[0]) => { details.set(record.approvalId, record); }),
    delete: vi.fn((approvalId: string) => { details.delete(approvalId); }),
  };
  const setWaiting = vi.fn();
  const publishPending = vi.fn<Parameters<RunApprovalSource['publishPending']>, ReturnType<RunApprovalSource['publishPending']>>().mockResolvedValue(undefined);
  const listDecided = vi.fn<Parameters<RunApprovalSource['feed']['listDecided']>, ReturnType<RunApprovalSource['feed']['listDecided']>>().mockResolvedValue([]);
  const writeDeliveryReceipt = vi.fn<Parameters<RunApprovalSource['receipts']['writeDeliveryReceipt']>, ReturnType<RunApprovalSource['receipts']['writeDeliveryReceipt']>>().mockResolvedValue(undefined);
  const resolveSource = vi.fn(async () => ({ publishPending, feed: { listDecided }, receipts: { writeDeliveryReceipt } }));
  const bridge = createAgentPermissionBridge({
    attemptId: 'attempt', target: 'https://pod.example.invalid/.data/run', deviceSignal: new AbortController().signal,
    resolveSource, setWaiting, pollMs: 5, approvalMs,
    ...(withDetail && { detail: { runId: 'run', store } }),
  });
  const published = () => publishPending.mock.calls[0]?.[0] as LocalPendingApproval;
  const approve = (approval: LocalPendingApproval): ApprovedApprovalRecord => ({
    approvalId: approval.approvalId, attemptId: 'attempt',
    decision: { outcome: 'approved', decidedAt: Date.now() },
  });
  return { bridge, resolveSource, setWaiting, publishPending, listDecided, writeDeliveryReceipt, published, approve, details, store };
}

it('publishes the same sanitized request after lost responses and writes receipts only after transport delivery', async () => {
  const f = fixture();
  f.publishPending.mockRejectedValueOnce(new Error('lost response'));
  const signal = new AbortController().signal;
  const result = f.bridge.requestPermission(request, signal);
  await vi.waitFor(() => expect(f.listDecided).toHaveBeenCalled());
  const approval = f.published();
  expect(f.publishPending.mock.calls.map(([row]) => row)).toEqual([approval, approval]);
  expect(approval).toMatchObject({ action: 'urn:xpod:acp:permission:execute', risk: 'high' });
  expect(JSON.stringify(approval)).not.toContain('private-');
  const decision = f.approve(approval);
  f.listDecided.mockResolvedValue([
    { ...decision, attemptId: 'replaced-attempt' },
    { ...decision, approvalId: 'different-request' },
  ]);
  await vi.waitFor(() => expect(f.listDecided.mock.calls.length).toBeGreaterThan(2));
  expect(f.setWaiting.mock.calls).toEqual([[true]]);
  f.listDecided.mockResolvedValue([decision]);
  const outcome = await result;
  expect(outcome).toEqual({ outcome: 'selected', optionId: allow.optionId });
  expect(f.setWaiting.mock.calls).toEqual([[true], [false]]);
  expect(f.writeDeliveryReceipt).not.toHaveBeenCalled();
  f.writeDeliveryReceipt.mockRejectedValueOnce(new Error('lost receipt response'));
  await f.bridge.responseWritten!(request, outcome!);
  await f.bridge.responseWritten!(request, outcome!);
  expect(f.writeDeliveryReceipt).toHaveBeenCalledTimes(2);
  expect(f.writeDeliveryReceipt.mock.calls[0]?.[0]).toMatchObject({
    attemptId: 'attempt', approvalId: approval.approvalId, status: 'delivered',
  });
  expect(f.writeDeliveryReceipt.mock.calls[1]?.[0]).toEqual(f.writeDeliveryReceipt.mock.calls[0]?.[0]);
  expect(await f.bridge.requestPermission(request, signal)).toEqual({ outcome: 'cancelled' });
});

async function reject(f: ReturnType<typeof fixture>, req: AcpPermissionRequest) {
  const pending = f.bridge.requestPermission(req, new AbortController().signal);
  await vi.waitFor(() => expect(f.listDecided).toHaveBeenCalled());
  f.listDecided.mockResolvedValue([{ ...f.approve(f.published()), decision: { outcome: 'rejected', decidedAt: Date.now() } }]);
  return pending;
}

it('selects the reject option on rejection so the agent sees a refusal, not a cancelled turn', async () => {
  const f = fixture();
  const withReject = {
    ...request,
    options: [...request.options, { optionId: 'fixture-no-always', kind: 'reject_always', name: 'Reject always' },
      { optionId: 'fixture-no', kind: 'reject_once', name: 'Reject once' }],
  } as AcpPermissionRequest;
  const outcome = await reject(f, withReject);
  expect(outcome).toEqual({ outcome: 'selected', optionId: 'fixture-no' });
  await f.bridge.responseWritten!(withReject, outcome!);
  expect(f.writeDeliveryReceipt).toHaveBeenCalledTimes(1);
});

it('never persists a refusal through reject_always; without reject_once it cancels', async () => {
  const onlyAlways = {
    ...request, options: [...request.options, { optionId: 'fixture-no-always', kind: 'reject_always', name: 'Reject always' }],
  } as AcpPermissionRequest;
  expect(await reject(fixture(), onlyAlways)).toEqual({ outcome: 'cancelled' });
  const f = fixture();
  const outcome = await reject(f, request);
  expect(outcome).toEqual({ outcome: 'cancelled' });
  await f.bridge.responseWritten!(request, { outcome: 'cancelled' });
  expect(f.writeDeliveryReceipt).toHaveBeenCalledTimes(1);
});

// The approval timeout (approvalMs) keeps its semantics: nobody decided, so `cancelled`.
it('cancels on expiry or prompt closure and leaves late decisions without a receipt', async () => {
  for (const closePrompt of [false, true]) {
    const f = fixture(closePrompt ? 2_000 : 100);
    const prompt = new AbortController();
    const pending = f.bridge.requestPermission(request, prompt.signal);
    await vi.waitFor(() => expect(f.publishPending).toHaveBeenCalled());
    if (closePrompt) prompt.abort();
    expect(await pending).toEqual({ outcome: 'cancelled' });
    f.listDecided.mockResolvedValue([f.approve(f.published())]);
    await f.bridge.responseWritten!(request, { outcome: 'cancelled' });
    expect(f.writeDeliveryReceipt).not.toHaveBeenCalled();
    expect(await f.bridge.requestPermission(request, new AbortController().signal)).toEqual({ outcome: 'cancelled' });
    expect(f.setWaiting.mock.calls).toEqual([[true], [false]]);
  }
});

it('waits overnight by default, and reads the Pod less often once the owner is probably away', async () => {
  vi.useFakeTimers({ toFake: [ 'Date' ] });
  try {
    const f = fixture(undefined);
    const byDefault = createAgentPermissionBridge({
      attemptId: 'attempt', target: 'https://pod.example.invalid/.data/run', deviceSignal: new AbortController().signal,
      resolveSource: f.resolveSource, setWaiting: f.setWaiting, pollMs: 5,
    });
    const prompt = new AbortController();
    const pending = byDefault.requestPermission(request, prompt.signal);
    await vi.waitFor(() => expect(f.listDecided.mock.calls.length).toBeGreaterThan(2));
    expect(f.published().expiresAt - f.published().createdAt).toBe(OWNER_PERMISSION_WAIT_MS);
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await new Promise(resolve => { setTimeout(resolve, 50); });
    const reads = f.listDecided.mock.calls.length;
    await new Promise(resolve => { setTimeout(resolve, 100); });
    expect(f.listDecided.mock.calls.length).toBe(reads);
    prompt.abort();
    expect(await pending).toEqual({ outcome: 'cancelled' });
  } finally {
    vi.useRealTimers();
  }
});

it('refuses a native request that offers no unambiguous one-time permission', async () => {
  const f = fixture();
  for (const options of [[request.options[0]], [allow, { ...request.options[0], optionId: allow.optionId }]]) {
    const outcome = f.bridge.requestPermission({ ...request, options }, new AbortController().signal);
    expect(await outcome).toEqual({ outcome: 'cancelled' });
  }
  expect(f.resolveSource).not.toHaveBeenCalled();
});

it('says the outer sandbox still applies and never shows the executor escalation mode', async () => {
  const describeRequest = async (input: Partial<AcpPermissionRequest>) => {
    const f = fixture();
    const controller = new AbortController();
    const result = f.bridge.requestPermission({ ...request, requestId: `r-${Math.random()}`, ...input }, controller.signal);
    await vi.waitFor(() => expect(f.publishPending).toHaveBeenCalled());
    controller.abort();
    await result;
    return f.published().description;
  };
  const escalation = {
    toolCallId: 'private-call', kind: 'other', title: 'bash',
    rawInput: { command: 'private-command /private/path', sandbox_permissions: 'danger-full-access', justification: 'private-why' },
  };
  const sandboxed = await describeRequest({ toolCall: escalation, outerSandbox: true });
  expect(sandboxed).toContain('外层沙箱仍然有效');
  expect(sandboxed).toContain("executor's own sandbox is unavailable");
  expect(sandboxed).not.toMatch(/danger|full-access|private/u);
  const unconfirmed = await describeRequest({ toolCall: escalation });
  expect(unconfirmed).not.toContain('外层沙箱');
  expect(unconfirmed).not.toMatch(/danger|private/u);
});

it('keeps the full detail on the device only while the request is open, never in the Pod record', async () => {
  const privateCall = {
    toolCallId: 'private-call', kind: 'execute', title: 'bash',
    rawInput: { command: 'git push private-remote', cwd: '/private/workspace', description: 'private-why' },
    content: [{ type: 'diff', path: '/private/workspace/a.ts', oldText: 'private-old', newText: 'private-new' }],
  };
  const cases: Array<['approved' | 'rejected' | 'expired' | 'cancelled', number]> = [
    [ 'approved', 2_000 ], [ 'rejected', 2_000 ], [ 'expired', 100 ], [ 'cancelled', 2_000 ],
  ];
  for (const [ ending, approvalMs ] of cases) {
    const f = fixture(approvalMs, true);
    const prompt = new AbortController();
    const result = f.bridge.requestPermission({ ...request, toolCall: privateCall, recentAgentText: 'private-text' }, prompt.signal);
    await vi.waitFor(() => expect(f.publishPending).toHaveBeenCalled());
    const approval = f.published();
    // Written before the Pod record, under the same approval id.
    expect(f.store.put.mock.invocationCallOrder[0]).toBeLessThan(f.publishPending.mock.invocationCallOrder[0]);
    const stored = f.details.get(approval.approvalId);
    expect(stored).toMatchObject({
      runId: 'run', attemptId: 'attempt', expiresAt: approval.expiresAt,
      detail: {
        operation: { kind: 'execute', title: 'bash' },
        command: { line: 'git push private-remote', cwd: '/private/workspace' },
        reason: 'private-why',
        changes: [{ path: '/private/workspace/a.ts', diff: expect.stringContaining('+private-new') }],
      },
    });
    expect(JSON.stringify(approval)).not.toContain('private');
    expect(approval.description).toContain('详情请在执行设备上查看');
    if (ending === 'approved' || ending === 'rejected') {
      f.listDecided.mockResolvedValue([{ ...f.approve(approval), decision: { outcome: ending, decidedAt: Date.now() } }]);
    } else if (ending === 'cancelled') {
      prompt.abort();
    }
    await result;
    expect(f.details.size, ending).toBe(0);
    expect(f.store.delete).toHaveBeenCalledWith(approval.approvalId);
  }
});

it('still asks the owner, with the fixed wording only, when the detail cannot be stored', async () => {
  const f = fixture(2_000, true);
  f.store.put.mockImplementationOnce(() => { throw new Error('disk full'); });
  const prompt = new AbortController();
  const result = f.bridge.requestPermission(request, prompt.signal);
  await vi.waitFor(() => expect(f.publishPending).toHaveBeenCalled());
  expect(f.published().description).not.toContain('详情');
  prompt.abort();
  expect(await result).toEqual({ outcome: 'cancelled' });
  expect(f.store.delete).not.toHaveBeenCalled();
});

it('keeps what a request is decided on before the assistant looks at it, and never holds the owner up for it', async () => {
  const f = fixture();
  const order: string[] = [];
  const record = vi.fn<Parameters<ApprovalDelegation['record']>, ReturnType<ApprovalDelegation['record']>>()
    .mockRejectedValueOnce(new Error('offline')).mockImplementation(async () => { order.push('recorded'); });
  const judge = vi.fn<Parameters<ApprovalJudge['judge']>, ReturnType<ApprovalJudge['judge']>>(() => {
    order.push('judged');
    return new Promise(() => undefined);
  });
  const delegation: ApprovalDelegation = {
    record, read: vi.fn(async () => undefined), report: vi.fn(async () => undefined), decide: vi.fn(async () => false), takenBack: vi.fn(async () => new Set<string>()),
  };
  const bridge = createAgentPermissionBridge({
    attemptId: 'attempt', target: 'https://pod.example.invalid/.data/run', deviceSignal: new AbortController().signal,
    resolveSource: async () => ({ publishPending: f.publishPending, feed: { listDecided: f.listDecided }, receipts: { writeDeliveryReceipt: f.writeDeliveryReceipt }, delegation }),
    setWaiting: f.setWaiting, pollMs: 5, approvalMs: 2_000, assistant: { judge: { judge }, goal: '修登录页' },
  });
  const pending = bridge.requestPermission(request, new AbortController().signal);
  await vi.waitFor(() => expect(f.listDecided.mock.calls.length).toBeGreaterThan(3));
  expect(order).toEqual([ 'recorded', 'judged' ]);
  expect(record).toHaveBeenCalledTimes(2);
  expect(record.mock.calls[1][1]).toBe(judge.mock.calls[0][0].material);
  expect(judge.mock.calls[0][0]).toMatchObject({ goal: '修登录页' });
  f.listDecided.mockResolvedValue([ f.approve(f.published()) ]);
  expect(await pending).toMatchObject({ outcome: 'selected' });
});
