import { expect, it, vi } from 'vitest';
import type { AcpPermissionRequest } from '../../src/api/chatkit/runtime/AcpAgentRuntime';
import { createAgentPermissionBridge } from '../../src/api/runs/AgentPermissionBridge';
import type { ApprovedApprovalRecord, LocalPendingApproval } from '../../src/api/runs/PiDurableToolRecovery';
import type { RunApprovalSource } from '../../src/api/runs/RunApprovalDelivery';

const allow = { optionId: 'fixture-once', kind: 'allow_once', name: 'Allow once' } as const;
const request: AcpPermissionRequest = {
  sessionId: 'private-session', requestId: 'private-request',
  toolCall: { toolCallId: 'private-call', kind: 'execute', title: 'private-title', rawInput: ['private-argument'] },
  options: [{ optionId: 'fixture-always', kind: 'allow_always', name: 'Allow always' }, allow],
};

function fixture(approvalMs = 2_000) {
  const setWaiting = vi.fn();
  const publishPending = vi.fn<Parameters<RunApprovalSource['publishPending']>, ReturnType<RunApprovalSource['publishPending']>>().mockResolvedValue(undefined);
  const listDecided = vi.fn<Parameters<RunApprovalSource['feed']['listDecided']>, ReturnType<RunApprovalSource['feed']['listDecided']>>().mockResolvedValue([]);
  const writeDeliveryReceipt = vi.fn<Parameters<RunApprovalSource['receipts']['writeDeliveryReceipt']>, ReturnType<RunApprovalSource['receipts']['writeDeliveryReceipt']>>().mockResolvedValue(undefined);
  const resolveSource = vi.fn(async () => ({ publishPending, feed: { listDecided }, receipts: { writeDeliveryReceipt } }));
  const bridge = createAgentPermissionBridge({
    attemptId: 'attempt', target: 'https://pod.example.invalid/.data/run', deviceSignal: new AbortController().signal,
    resolveSource, setWaiting, pollMs: 5, approvalMs,
  });
  const published = () => publishPending.mock.calls[0]?.[0] as LocalPendingApproval;
  const approve = (approval: LocalPendingApproval): ApprovedApprovalRecord => ({
    approvalId: approval.approvalId, attemptId: 'attempt',
    decision: { outcome: 'approved', decidedAt: Date.now() },
  });
  return { bridge, resolveSource, setWaiting, publishPending, listDecided, writeDeliveryReceipt, published, approve };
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

it('cancels on rejection without selecting a persistent option', async () => {
  const f = fixture();
  const pending = f.bridge.requestPermission(request, new AbortController().signal);
  await vi.waitFor(() => expect(f.listDecided).toHaveBeenCalled());
  f.listDecided.mockResolvedValue([{ ...f.approve(f.published()), decision: { outcome: 'rejected', decidedAt: Date.now() } }]);
  expect(await pending).toEqual({ outcome: 'cancelled' });
  await f.bridge.responseWritten!(request, { outcome: 'cancelled' });
  expect(f.writeDeliveryReceipt).toHaveBeenCalledTimes(1);
});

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
