import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { openLocalPiDevice, type OpenLocalPiDeviceOptions } from '../../src/api/runs/openLocalPiDevice';

it('opens one writer per verified scope and resumes its existing native Thread', async () => {
  const fixtureDir = path.resolve('.test-data', 'pi-device-wiring');
  await mkdir(fixtureDir, { recursive: true });
  const storageRoot = await mkdtemp(path.join(fixtureDir, 'device-'));
  const scope = { webId: 'https://pod.example/alice/profile#me', podIri: 'https://pod.example/alice/', deviceId: 'mini' };
  const thread = `${scope.podIri}.data/chat/default/index.ttl#thread_fixture`;
  const modelId = 'fixture-model';
  const baseUrl = 'http://127.0.0.1:3000/v1';
  const fetchGateway = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>(async (input, init) => {
    const request = new Request(input, init);
    expect(request.headers.get('x-xpod-pod-url')).toBe(scope.podIri);
    expect(await request.json()).toMatchObject({ model: modelId, stream: true });
    const choice = (delta: object, finish_reason: string | null) => {
      return JSON.stringify({ id: 'fixture', created: 1, model: modelId, choices: [{ index: 0, delta, finish_reason }] });
    };
    return new Response(
      `data: ${choice({ role: 'assistant', content: 'local answer' }, null)}\n\ndata: ${choice({}, 'stop')}\n\ndata: [DONE]\n\n`,
      { headers: { 'content-type': 'text/event-stream' } },
    );
  });
  const getPodContext = vi.fn(async () => undefined);
  const pod: OpenLocalPiDeviceOptions['pod'] = {
    createRunApprovalSource() { throw new Error('Fixture Pod is offline'); },
    async isProjectedRunCancellationRequested() { return false; },
    async syncNextLocalRunProjection() { throw new Error('Fixture Pod is offline'); },
  };
  const options: OpenLocalPiDeviceOptions = {
    storageRoot, scope, pod, resolvePodContext: getPodContext,
    gateway: {
      canonicalBaseUrl: baseUrl, runtimeBaseUrl: baseUrl, modelIds: [modelId], defaultModelId: modelId,
      fetch: fetchGateway, async resolveInvocation() { return { baseUrl, apiKey: 'fixture-only' }; },
    },
  };
  let opened: Awaited<ReturnType<typeof openLocalPiDevice>>;
  try {
    opened = await openLocalPiDevice(options, () => import('../../src/api/runs/PiDurableDeviceModule'));
    expect(opened?.sdkVersion).toBe(require('@earendil-works/pi-durable/package.json').version);
    const input = {
      thread, clientRequestId: 'local-fixture', body: 'preserve native conversation',
      workspace: `${scope.podIri}work/`, runner: 'pi:pi',
    };
    const first = opened!.device.startThread(input, scope);
    expect(await first.read()).toHaveLength(2);
    expect(await openLocalPiDevice(options, () => import('../../src/api/runs/PiDurableDeviceModule'))).toBeUndefined();
    await opened!.close();

    opened = await openLocalPiDevice(options, () => import('../../src/api/runs/PiDurableDeviceModule'));
    expect(opened).toBeDefined();
    expect(await opened!.device.startThread(input, scope).read()).toHaveLength(2);
    expect(fetchGateway).toHaveBeenCalledTimes(1);
    expect(await opened!.device.submitThreadTurn({ ...input, clientRequestId: 'next-local-fixture' }, scope)).toHaveLength(2);
    expect(fetchGateway).toHaveBeenCalledTimes(2);
    expect(await opened!.device.readThread(thread, scope)).toMatchObject({ conversation: expect.anything() });
    await expect(opened!.device.readThread(thread, { ...scope, deviceId: 'other' })).rejects.toThrow();
  } finally {
    await opened?.close();
    await rm(storageRoot, { recursive: true, force: true });
  }
});
