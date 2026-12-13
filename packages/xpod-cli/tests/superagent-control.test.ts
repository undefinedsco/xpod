import { describe, expect, it } from 'bun:test';
import {
  WORKER_RECEIPT_INITIAL_POLL_MS,
  WORKER_RECEIPT_MAX_POLL_MS,
  askWorker,
  nextWorkerReceiptPollDelayMs,
  superAgentControlCommand,
} from '../src/commands/superagent-control';
import {
  createWorkerMessageCapability,
  workerMessageActionId,
  workerMessageTextDigest,
} from '@undefineds.co/xpod-client';

const jsonResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

/** Reads the Worker-message operation out of the mocked request body. */
const readRequestOperation = (init?: RequestInit): string => {
  const raw = init?.body;
  const text = typeof raw === 'string' ? raw : '';
  if (!text) return '';
  try {
    const parsed = JSON.parse(text) as { operation?: unknown };
    return typeof parsed.operation === 'string' ? parsed.operation : '';
  } catch {
    return '';
  }
};

const ROUTE = {
  origin: 'https://device.test',
  webId: 'https://id.test/owner#me',
  podIri: 'https://pod.test/owner/',
};

function makeDelivery(input: { runId: string; messageId: string; text: string; targetDeviceId: string; attemptId: string }) {
  return {
    operation: 'send' as const,
    parentTaskId: 'task/super/2026/12/06/tasks.ttl#parent_1',
    parentThreadId: 'https://pod.test/owner/chat/t1/index.ttl#this',
    actionId: workerMessageActionId({
      runId: input.runId,
      targetDeviceId: input.targetDeviceId,
      messageId: input.messageId,
    }),
    runId: input.runId,
    targetDeviceId: input.targetDeviceId,
    attemptId: input.attemptId,
    messageId: input.messageId,
    digest: workerMessageTextDigest(input.text),
    text: input.text,
  };
}

describe('nextWorkerReceiptPollDelayMs', () => {
  it('doubles from 100ms and saturates at the 1000ms ceiling', () => {
    expect(WORKER_RECEIPT_INITIAL_POLL_MS).toBe(100);
    expect(WORKER_RECEIPT_MAX_POLL_MS).toBe(1_000);

    const delays = [0, 1, 2, 3, 4, 5].map((attempt) => nextWorkerReceiptPollDelayMs(attempt, 600_000));
    expect(delays).toEqual([100, 200, 400, 800, 1000, 1000]);
  });

  it('clamps the delay to the remaining wait and never returns a negative value', () => {
    expect(nextWorkerReceiptPollDelayMs(0, 40)).toBe(40);
    expect(nextWorkerReceiptPollDelayMs(2, 250)).toBe(250);
    expect(nextWorkerReceiptPollDelayMs(3, 100)).toBe(100);
    expect(nextWorkerReceiptPollDelayMs(5, 1)).toBe(1);
    expect(nextWorkerReceiptPollDelayMs(5, 0)).toBe(0);
    expect(nextWorkerReceiptPollDelayMs(5, -25)).toBe(0);
    expect(nextWorkerReceiptPollDelayMs(-4, 600_000)).toBe(100);
  });
});

describe('askWorker', () => {
  it('polls queued -> received -> received -> replied using bounded exponential backoff', async () => {
    const payload = {
      operation: 'admit-message' as const,
      runId: 'task/worker/2026/12/06/runs.ttl#run_backoff_1',
      messageId: 'message_backoff_1',
      text: 'please report status',
    };
    const capability = createWorkerMessageCapability();
    const delivery = makeDelivery({
      runId: payload.runId,
      messageId: payload.messageId,
      text: payload.text,
      targetDeviceId: 'device_1',
      attemptId: 'attempt_1',
    });

    const receiptStatuses = ['queued', 'received', 'received', 'replied'] as const;
    let index = 0;
    const recordedDelays: number[] = [];
    const observedOperations: string[] = [];

    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const operation = readRequestOperation(init);
      observedOperations.push(operation);
      if (operation === 'admit-message' || operation === 'reviewer-admit-message') {
        return jsonResponse({ delivery, route: ROUTE, messageStatus: 'queued' });
      }
      const status = receiptStatuses[index++] ?? 'replied';
      return jsonResponse({
        runId: payload.runId,
        targetDeviceId: 'device_1',
        messageId: payload.messageId,
        receipt: status === 'replied' ? { status: 'replied', reply: 'done' } : { status },
      });
    }) as unknown as typeof fetch;

    const result = await askWorker(payload, {
      url: 'https://gateway.test',
      podUrl: 'https://pod.test/owner/',
      token: 'test-token',
      fetchImpl,
      capability,
      waitMs: 60_000,
      sleepImpl: async (ms: number) => {
        recordedDelays.push(ms);
      },
    });

    expect(recordedDelays).toEqual([100, 200, 400]);
    expect(index).toBe(receiptStatuses.length);
    expect(observedOperations).toEqual(['admit-message', 'send', 'receipt', 'receipt', 'receipt']);
    expect(result.runId).toBe(payload.runId);
    expect(result.messageId).toBe(payload.messageId);
    expect(result.receipt).toEqual({ status: 'replied', reply: 'done' });
  });

  it('stops polling at the deadline instead of sleeping past it', async () => {
    const payload = {
      operation: 'admit-message' as const,
      runId: 'task/worker/2026/12/06/runs.ttl#run_backoff_2',
      messageId: 'message_backoff_2',
      text: 'still there?',
    };
    const delivery = makeDelivery({
      runId: payload.runId,
      messageId: payload.messageId,
      text: payload.text,
      targetDeviceId: 'device_2',
      attemptId: 'attempt_2',
    });
    const recordedDelays: number[] = [];
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const operation = readRequestOperation(init);
      if (operation === 'admit-message') {
        return jsonResponse({ delivery, route: ROUTE, messageStatus: 'queued' });
      }
      return jsonResponse({
        runId: payload.runId,
        targetDeviceId: 'device_2',
        messageId: payload.messageId,
        receipt: { status: 'received' },
      });
    }) as unknown as typeof fetch;

    const result = await askWorker(payload, {
      url: 'https://gateway.test',
      podUrl: 'https://pod.test/owner/',
      token: 'test-token',
      fetchImpl,
      capability: createWorkerMessageCapability(),
      waitMs: 0,
      sleepImpl: async (ms: number) => {
        recordedDelays.push(ms);
      },
    });

    expect(recordedDelays).toEqual([]);
    expect(result.receipt).toEqual({ status: 'received' });
  });

  it('keeps superagent control hidden from top-level user help while remaining invocable', () => {
    expect(superAgentControlCommand.command).toBe('superagent <operation>');
    expect(superAgentControlCommand.describe).toBe(false);
  });
});
