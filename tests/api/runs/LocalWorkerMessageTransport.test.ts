import { expect, it, vi } from 'vitest';
import {
  createLocalWorkerMessageHttpTransport,
  type LocalWorkerMessageRequest,
} from '../../../src/api/runs/LocalWorkerMessageTransport';

const request = {
  operation: 'send',
  parentTaskId: 'index.ttl#task_supervisor',
  parentThreadId: 'task/supervisor/index.ttl#thread_supervisor',
  actionId: 'question_action',
  runId: 'task/worker/2026/12/06/runs.ttl#run_worker',
  targetDeviceId: 'device_worker',
  attemptId: 'attempt_worker',
  messageId: 'question',
  text: 'Where is the implementation?',
  digest: '1'.repeat(64),
} satisfies LocalWorkerMessageRequest;

const { runId, targetDeviceId, attemptId, messageId } = request;
const binding = { runId, targetDeviceId, attemptId, messageId };

it('uses the authenticated device connection and keeps queued and replied receipts distinct', async () => {
  const fetch = vi.fn<Parameters<typeof globalThis.fetch>, ReturnType<typeof globalThis.fetch>>()
    .mockResolvedValueOnce(Response.json({ ...binding, receipt: { status: 'queued' } }))
    .mockResolvedValueOnce(Response.json({ ...binding, receipt: { status: 'replied', reply: 'implementation.txt' } }));
  const transport = createLocalWorkerMessageHttpTransport(new URL('https://executor.example/'), fetch);
  await expect(transport(request)).resolves.toEqual({ status: 'queued' });
  const { text: _text, ...remaining } = request;
  const receiptRequest = { ...remaining, operation: 'receipt' as const };
  await expect(transport(receiptRequest)).resolves.toEqual({ status: 'replied', reply: 'implementation.txt' });
  const [url, options] = fetch.mock.calls[1];
  expect(String(url)).toBe('https://executor.example/v1/runs/worker-messages');
  expect(options).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store' });
  expect(JSON.parse(String(options?.body))).toEqual(receiptRequest);
});

it.each(['runId', 'targetDeviceId', 'messageId'] as const)(
  'refuses a response that names a different %s',
  async field => {
    const fetch: typeof globalThis.fetch = async () =>
      Response.json({ ...binding, [field]: 'different', receipt: { status: 'replied', reply: 'unrelated' } });
    const transport = createLocalWorkerMessageHttpTransport(new URL('https://executor.example/'), fetch);
    await expect(transport(request)).rejects.toThrow('does not match the request');
  },
);

it('accepts a receipt when attemptId advances during a same-environment Harness switch', async () => {
  const fetch: typeof globalThis.fetch = async () =>
    Response.json({ ...binding, attemptId: 'attempt_after_switch', receipt: { status: 'replied', reply: 'continued' } });
  const transport = createLocalWorkerMessageHttpTransport(new URL('https://executor.example/'), fetch);
  await expect(transport({ ...request, operation: 'receipt' })).resolves.toEqual({ status: 'replied', reply: 'continued' });
});
