import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createRegistry } from '@earendil-works/pi-durable';
import { expect, it, vi } from 'vitest';
import { createLocalPiGatewayModels, LOCAL_PI_GATEWAY_PROVIDER } from '../../src/api/runs/LocalPiGatewayModels';
import { PiDurableHarnessHost } from '../../src/api/runs/PiDurableHarnessHost';
import { LOCAL_EXECUTION_PROOF_HEADER } from '../../src/api/ai-gateway/auth/LocalExecutionProof';

const canonicalBaseUrl = 'https://gateway.example/v1';
const runtimeBaseUrl = 'http://127.0.0.1:3000/v1';
const podIri = 'https://pod.example/alice/';
const modelId = 'fixture-model';

function response(answer: string): Response {
  const chunk = (choice: object) => JSON.stringify({
    id: 'fixture', object: 'chat.completion.chunk', created: 1, model: modelId,
    choices: [{ index: 0, ...choice }],
  });
  return new Response([
    `data: ${chunk({ delta: { role: 'assistant', content: answer }, finish_reason: null })}\n\n`,
    `data: ${chunk({ delta: {}, finish_reason: 'stop' })}\n\n`,
    'data: [DONE]\n\n',
  ].join(''), { headers: { 'content-type': 'text/event-stream' } });
}

it('reopens a native conversation and obtains fresh Gateway credentials for its next request', async () => {
  const parent = path.resolve('.test-data', 'pi-local-gateway');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, 'native-'));
  const received: { key: string | null; pod: string | null; body: unknown }[] = [];
  const sessions: (string | null)[] = [];
  const proofs: (string | null)[] = [];
  let apiKey = 'fixture-first-lease';
  const resolveInvocation = vi.fn(async (_signal: AbortSignal, _sessionId?: string) => ({
    baseUrl: canonicalBaseUrl,
    apiKey,
    ...(apiKey === 'fixture-first-lease' ? { localExecutionProof: 'fixture-proof' } : {}),
  }));
  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    expect(request.url).toBe(`${runtimeBaseUrl}/chat/completions`);
    expect(request.redirect).toBe('error');
    sessions.push(request.headers.get('x-opencode-session'));
    proofs.push(request.headers.get(LOCAL_EXECUTION_PROOF_HEADER));
    received.push({ key: request.headers.get('authorization'), pod: request.headers.get('x-xpod-pod-url'), body: await request.json() });
    return response(`answer ${received.length}`);
  };
  const open = async () => PiDurableHarnessHost.open({
    storageDir: root, registry: createRegistry(),
    models: await createLocalPiGatewayModels({
      canonicalBaseUrl, runtimeBaseUrl, podIri, modelIds: [modelId], resolveInvocation, fetch: transport,
    }),
  }, BACKGROUND_CONTEXT);
  let host: PiDurableHarnessHost | undefined;
  try {
    host = (await open()).host;
    const conversation = await host.rootConversation();
    await conversation.configure({
      model: { provider: LOCAL_PI_GATEWAY_PROVIDER, modelId },
    }, BACKGROUND_CONTEXT);
    const first = await host.submit(conversation.id, { type: 'input', requestId: 'first', content: 'first question' });
    expect((await host.waitForSubmission(first)).status).toBe('done');
    await host.close();
    expect((await readFile(path.join(root, 'runtime.sqlite'))).includes(Buffer.from(apiKey))).toBe(false);
    apiKey = 'fixture-next-lease';
    host = (await open()).host;
    const second = await host.submit(conversation.id, { type: 'input', requestId: 'next', content: 'next question' });
    expect((await host.waitForSubmission(second)).status).toBe('done');
    expect(resolveInvocation).toHaveBeenCalledTimes(2);
    expect(sessions[0]).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(sessions[1]).toBe(sessions[0]);
    expect(resolveInvocation.mock.calls.map(call => call[1])).toEqual(sessions);
    expect(proofs).toEqual(['fixture-proof', null]);
    expect(received).toEqual([
      { key: 'Bearer fixture-first-lease', pod: podIri, body: expect.objectContaining({ model: modelId, stream: true }) },
      { key: 'Bearer fixture-next-lease', pod: podIri, body: expect.objectContaining({
        model: modelId, stream: true,
        messages: expect.arrayContaining([expect.objectContaining({ role: 'assistant', content: 'answer 1' })]),
      }) },
    ]);
    expect(JSON.stringify(received.map(entry => entry.body))).not.toContain('fixture-first-lease');
  } finally {
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('refuses an invocation for another Gateway and never obtains one after cancellation', async () => {
  const transport = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>(async () => response('unexpected'));
  const resolveInvocation = vi.fn(async () => ({ baseUrl: 'https://wrong.example/v1', apiKey: 'fixture-unusable-lease' }));
  const models = await createLocalPiGatewayModels({
    canonicalBaseUrl, runtimeBaseUrl, podIri, modelIds: [modelId], resolveInvocation, fetch: transport,
  });
  const model = models.getModel(LOCAL_PI_GATEWAY_PROVIDER, modelId)!;
  const context = { messages: [{ role: 'user' as const, content: 'test', timestamp: 1 }] };
  expect((await models.completeSimple(model, context)).stopReason).toBe('error');
  expect(resolveInvocation).toHaveBeenCalledTimes(1);
  const controller = new AbortController();
  controller.abort();
  expect((await models.completeSimple(model, context, { signal: controller.signal })).stopReason).toBe('aborted');
  expect(resolveInvocation).toHaveBeenCalledTimes(1);
  expect(transport).not.toHaveBeenCalled();
});
