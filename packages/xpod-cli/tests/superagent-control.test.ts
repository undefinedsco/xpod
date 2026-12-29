import { describe, expect, it, spyOn } from 'bun:test';
import yargs from 'yargs';
import {
  WORKER_RECEIPT_INITIAL_POLL_MS,
  WORKER_RECEIPT_MAX_POLL_MS,
  askWorker,
  executeSuperAgentControlCommand,
  type SuperAgentControlPayload,
  nextWorkerReceiptPollDelayMs,
  superAgentControlCommand,
} from '../src/commands/superagent-control';
import {
  SUPERVISOR_CONTROL_RELATIVE_PATH,
  SUPERVISOR_REVIEWER_RELATIVE_PATH,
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

describe('controller lease and recovery commands', () => {
  const digest = 'a'.repeat(64);
  const current = { instanceId: 'controller-run', generation: 3 };
  const response = {
    status: 'current', instanceId: 'controller-run', current,
    leaseExpiresAt: '2026-12-27T00:02:00.000Z', expired: false,
  };
  const payloads: SuperAgentControlPayload[] = [
    { operation: 'renew', expectedGeneration: 3 },
    { operation: 'recover-legacy', previousInstanceId: 'previous-run', expectedGeneration: 3 },
    { operation: 'recovery' },
    { operation: 'resume', snapshotDigest: digest, expectedGeneration: 3 },
  ];

  it.each(payloads)('posts the explicit %j payload and preserves its response', async (payload) => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const result = payload.operation === 'recovery' ? {
      ...response, snapshotDigest: digest, pendingActions: [],
      children: [{ taskId: 'child-task', status: 'active', runId: 'child-run', runStatus: 'running' }],
    } : response;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return jsonResponse(result);
    }) as typeof fetch;
    expect(await executeSuperAgentControlCommand(payload, {
      url: 'https://gateway.test', podUrl: 'https://pod.test/owner/', token: 'test-token', fetchImpl,
    })).toEqual(result);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain('/owner/.data/task/superagent-control');
    expect(calls[0].init?.method).toBe('POST');
    expect(JSON.parse(calls[0].init?.body as string)).toEqual(payload);
  });

  it.each([undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, '3'])(
    'rejects invalid explicit generation %p before contacting the Pod', async (expectedGeneration) => {
      let calls = 0;
      const fetchImpl = (async () => { calls += 1; return jsonResponse(response); }) as typeof fetch;
      for (const operation of ['renew', 'recover-legacy', 'resume']) {
        await expect(executeSuperAgentControlCommand({
          operation, expectedGeneration, previousInstanceId: 'old-run', snapshotDigest: digest,
        } as unknown as SuperAgentControlPayload, {
          url: 'https://gateway.test', podUrl: 'https://pod.test/owner/', token: 'test-token', fetchImpl,
        })).rejects.toMatchObject({ code: 'invalid_argument', exitCode: 2 });
      }
      expect(calls).toBe(0);
    },
  );

  it.each([undefined, '', '   '])('requires an explicit previous instance %p for legacy recovery', async (previousInstanceId) => {
    await expect(executeSuperAgentControlCommand({
      operation: 'recover-legacy', expectedGeneration: 3, previousInstanceId,
    } as SuperAgentControlPayload)).rejects.toMatchObject({ code: 'missing_option', exitCode: 2 });
  });

  it.each([undefined, '', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64), digest + '\n', ' ' + digest])(
    'rejects invalid recovery digest %p without normalizing it', async (snapshotDigest) => {
      await expect(executeSuperAgentControlCommand({
        operation: 'resume', expectedGeneration: 3, snapshotDigest,
      } as SuperAgentControlPayload)).rejects.toMatchObject({ code: 'invalid_argument', exitCode: 2 });
    },
  );

  it.each([
    ['renew', '--expected-generation', '3'],
    ['recover-legacy', '--expected-generation', '3', '--previous-instance-id', 'previous-run'],
    ['recovery'],
    ['resume', '--expected-generation', '3', '--snapshot-digest', digest],
  ])('parses %p and preserves the CLI JSON envelope', async (...args) => {
    const previousToken = process.env.XPOD_INVOCATION_TOKEN;
    process.env.XPOD_INVOCATION_TOKEN = 'xpod_inv_v1.test-only';
    const posted: unknown[] = [];
    const output: string[] = [];
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (_input: RequestInfo | URL, init?: RequestInit) => {
      posted.push(JSON.parse(init?.body as string));
      return jsonResponse(response);
    }) as typeof fetch);
    const logSpy = spyOn(console, 'log').mockImplementation((value) => { output.push(String(value)); });
    try {
      await yargs().exitProcess(false).command(superAgentControlCommand).parseAsync([
        'superagent', ...args, '--json', '--url', 'https://gateway.test', '--pod-url', 'https://pod.test/owner/',
      ]);
      expect(posted).toHaveLength(1);
      expect(posted[0]).toEqual(payloads.find((payload) => payload.operation === args[0]));
      expect(JSON.parse(output.join(''))).toEqual({
        ok: true, code: 'superagent_control', data: response, warnings: [],
      });
      expect(output.join('')).not.toContain('xpod_inv_v1.test-only');
    } finally {
      fetchSpy.mockRestore();
      logSpy.mockRestore();
      if (previousToken === undefined) delete process.env.XPOD_INVOCATION_TOKEN;
      else process.env.XPOD_INVOCATION_TOKEN = previousToken;
    }
  });

  it('redacts credentials from a refused recovery response', async () => {
    const fetchImpl = (async () => new Response(
      JSON.stringify({ error: { code: 'STALE_SUPERVISOR', message: 'xpod_inv_v1.test-only' } }),
      { status: 409, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch;
    let failure: unknown;
    try {
      await executeSuperAgentControlCommand({ operation: 'resume', expectedGeneration: 3, snapshotDigest: digest }, {
        url: 'https://gateway.test', podUrl: 'https://pod.test/owner/', token: 'test-token', fetchImpl,
      });
    } catch (error) { failure = error; }
    expect(failure).toMatchObject({ message: 'SuperAgent control request failed', data: { status: 409 } });
    expect(JSON.stringify(failure)).not.toContain('xpod_inv_v1.test-only');
  });
});

describe('independent reviewer commands', () => {
  const runId = 'task/worker/2026/12/27/runs.ttl#run_target';
  const opinion = { operation: 'reviewer-opinion', runId, evidenceDigest: 'a'.repeat(64),
    verdict: 'approved', summary: 'Verified the exact evidence set' } as const;

  function client() {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const options = { url: 'https://pod.test', podUrl: 'https://pod.test/owner/', token: 'fixture-token',
      fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
        requests.push({ url: String(url), init });
        return jsonResponse({ status: 'current', runId, evidenceIds: ['evidence/2026/12/27.ttl#e1'] });
      }) as typeof fetch,
    };
    return { requests, options };
  }

  it.each([
    { operation: 'reviewer-inspect', runId }, opinion,
  ] as SuperAgentControlPayload[])('posts %j to the reviewer path with the wire operation', async payload => {
    const { requests, options } = client();
    const result = await executeSuperAgentControlCommand(payload, options);
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe(new URL(SUPERVISOR_REVIEWER_RELATIVE_PATH, options.podUrl).href);
    expect(requests[0].init?.method).toBe('POST');
    expect(JSON.parse(String(requests[0].init?.body))).toEqual({ ...payload, operation: payload.operation.replace('reviewer-', '') });
    expect(result).toEqual({ status: 'current', runId, evidenceIds: ['evidence/2026/12/27.ttl#e1'] });
  });

  it('preserves grant-reviewer target and reviewer identities on the control path', async () => {
    const { requests, options } = client();
    const payload = { operation: 'grant-reviewer', runId, reviewerRunId: 'task/reviewer/2026/12/27/runs.ttl#run_reviewer' } as const;
    await executeSuperAgentControlCommand(payload, options);
    expect(requests[0].url).toBe(new URL(SUPERVISOR_CONTROL_RELATIVE_PATH, options.podUrl).href);
    expect(JSON.parse(String(requests[0].init?.body))).toEqual(payload);
  });

  it.each([
    { evidenceDigest: 'A'.repeat(64) }, { evidenceDigest: 'a'.repeat(63) },
    { evidenceDigest: 'a'.repeat(65) }, { evidenceDigest: 'a'.repeat(64) + '\n' },
    { evidenceDigest: 'g'.repeat(64) }, { evidenceDigest: '' },
    { verdict: 'accepted' }, { verdict: '' }, { verdict: undefined },
    { summary: '' }, { summary: ' \n\t' }, { summary: 'x'.repeat(4097) },
    { summary: '规'.repeat(1366) }, { summary: undefined },
  ])('rejects invalid opinion before sending a request (case %#)', async patch => {
    const { requests, options } = client();
    await expect(executeSuperAgentControlCommand({ ...opinion, ...patch } as SuperAgentControlPayload, options))
      .rejects.toMatchObject({ code: 'invalid_reviewer_opinion', exitCode: 2 });
    expect(requests).toHaveLength(0);
  });

  it.each(['reviewer-inspect', 'reviewer-opinion'] as const)('requires a target Run for %s', async operation => {
    const { requests, options } = client();
    await expect(executeSuperAgentControlCommand({ ...opinion, operation, runId: '  ' }, options))
      .rejects.toMatchObject({ code: 'missing_option', exitCode: 2 });
    expect(requests).toHaveLength(0);
  });

  it.each(['approved', 'rejected', 'change_requested'] as const)('accepts verdict %s and a summary of exactly 4096 UTF-8 bytes', async verdict => {
    const { requests, options } = client();
    const summary = '规'.repeat(1365) + 'x';
    await executeSuperAgentControlCommand({ ...opinion, verdict, summary }, options);
    expect(JSON.parse(String(requests[0].init?.body)).summary).toBe(summary);
  });
});
