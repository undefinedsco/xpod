import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { openLocalPiDevice, type OpenLocalPiDeviceOptions } from '../../src/api/runs/openLocalPiDevice';
import { runExecutionScopeKey, type RunProjectionScope } from '../../src/api/runs/RunProjectionOutbox';

const sdkVersion = (createRequire(import.meta.url)('@earendil-works/pi-durable/package.json') as { version: string }).version;

const ROOT = path.join(process.cwd(), '.test-data/pi-gateway-retry-budget');
const scratchDirectories: string[] = [];

afterAll(async () => {
  await Promise.all(scratchDirectories.map(directory => rm(directory, { recursive: true, force: true })));
});

interface GatewayRequest {
  method: string;
  url: string;
  pod: string | null;
  authorization: string | null;
  body: string;
}

/**
 * A real loopback Gateway. The first model request fails with a retryable
 * transport response; later requests answer, so the next explicit turn proves
 * the device still works after the failed Run.
 *
 * The injected fault is a retryable HTTP transport failure (503 with the
 * Gateway's `server_error` body). It is not a model crash: a crash inside a
 * provider adapter would leave the request path differently, and nothing here
 * claims that acceptance.
 */
async function gatewayFixture(): Promise<{
  baseUrl: string;
  requests: GatewayRequest[];
  close(): Promise<void>;
}> {
  const requests: GatewayRequest[] = [];
  let failing = true;
  const model = 'fixture-model';
  const choice = (delta: object, finishReason: string | null) => JSON.stringify({
    id: 'fixture', created: 1, model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({
        method: request.method ?? '',
        url: request.url ?? '',
        pod: request.headers['x-xpod-pod-url'] as string | undefined ?? null,
        authorization: request.headers.authorization ?? null,
        body,
      });
      if (failing) {
        failing = false;
        response.writeHead(503, { 'content-type': 'application/json' });
        response.end(JSON.stringify({
          error: { message: 'fixture retryable Gateway failure', type: 'server_error' },
        }));
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end([
        `data: ${choice({ role: 'assistant', content: 'answer after the failed attempt' }, null)}`,
        `data: ${choice({}, 'stop')}`,
        'data: [DONE]',
        '',
      ].join('\n\n'));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback Gateway address');
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

it('makes Gateway the only request-retry owner for an installed Pi device', async () => {
  await mkdir(ROOT, { recursive: true });
  const storageRoot = await mkdtemp(path.join(ROOT, 'device-'));
  scratchDirectories.push(storageRoot);
  const gateway = await gatewayFixture();
  const scope: RunProjectionScope = {
    webId: 'https://pod.example/alice/profile#me',
    podIri: 'https://pod.example/alice/',
    deviceId: 'fixture-device',
  };
  const thread = `${scope.podIri}.data/chat/default/index.ttl#thread_gateway_retry`;
  const modelId = 'fixture-model';
  const gatewayBase = gateway.baseUrl;
  const pod: OpenLocalPiDeviceOptions['pod'] = {
    createRunApprovalSource() { throw new Error('Fixture Pod is offline'); },
    async isProjectedRunCancellationRequested() { return false; },
    async syncNextLocalRunProjection() { return false; },
  };
  const options: OpenLocalPiDeviceOptions = {
    storageRoot,
    scope,
    pod,
    async resolvePodContext() { return undefined; },
    gateway: {
      canonicalBaseUrl: gatewayBase,
      runtimeBaseUrl: gatewayBase,
      modelIds: [modelId],
      defaultModelId: modelId,
      async resolveInvocation() { return { baseUrl: gatewayBase, apiKey: 'fixture-only' }; },
    },
  };
  const clientRequestId = 'fixture-gateway-retry';
  const requestId = `chat-${createHash('sha256')
    .update(JSON.stringify([thread, clientRequestId])).digest('hex')}`;
  const scopeKey = createHash('sha256').update(runExecutionScopeKey(scope)).digest('hex');
  const scopeStorage = path.join(storageRoot, scopeKey);
  let opened: Awaited<ReturnType<typeof openLocalPiDevice>>;
  try {
    opened = await openLocalPiDevice(options, () => import('../../src/api/runs/PiDurableDeviceModule'));
    expect(opened?.sdkVersion).toBe(sdkVersion);
    const firstTurn = {
      thread, clientRequestId, body: 'fixture first turn', workspace: `${scope.podIri}work/`, runner: 'pi:pi',
    };
    const first = opened!.device.startThread(firstTurn, scope);

    // The normal installed writer durably accepts this Run and its exact receipt.
    expect(first.createdAt).toBeGreaterThan(0);
    expect(opened!.device.scheduledReceiptForScope(requestId, scope)).toMatchObject({
      requestId,
      targetDeviceId: scope.deviceId,
      projection: { thread, workspace: `${scope.podIri}work/`, runner: 'pi:pi' },
    });

    const outcome = await first.read(AbortSignal.timeout(30_000)).then(value => value, error => error);
    // The Harness must not schedule another model attempt on this Run: the
    // Gateway transport owns the request retry budget, and this fixture's
    // response was a retryable 503.
    expect(gateway.requests).toHaveLength(1);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain('ended without an answer');
    expect(gateway.requests[0]).toMatchObject({
      method: 'POST', url: '/v1/chat/completions', pod: scope.podIri, authorization: 'Bearer fixture-only',
    });
    expect(JSON.parse(gateway.requests[0]!.body)).toMatchObject({ model: modelId, stream: true });

    // Two separate private SQLite databases: the SDK's durable runtime and the
    // device's dispatch/outbox store. Neither is the main workspace database.
    for (const filename of ['runtime.sqlite', 'device.sqlite']) {
      const info = await stat(path.join(scopeStorage, filename));
      expect(info.isFile()).toBe(true);
      expect(info.size).toBeGreaterThan(0);
    }
    if (process.platform !== 'win32') {
      expect((await stat(scopeStorage)).mode & 0o077).toBe(0);
    }

    const native = await opened!.device.readThread(thread, scope);
    const entries = await native!.conversation!.entries(
      { order: 'ascending' }, 100, undefined, BACKGROUND_CONTEXT,
    );
    const assistantMessages = entries.items
      .flatMap(entry => entry.model ?? [])
      .filter(message => message.role === 'assistant');
    expect(assistantMessages).toHaveLength(1);
    expect(assistantMessages[0]).toMatchObject({ stopReason: 'error' });
    expect(String(assistantMessages[0]!.errorMessage)).toContain('fixture retryable Gateway failure');

    // A transport failure ends that Run; the next explicit input is a new turn
    // on the same device and succeeds with exactly one more Gateway request.
    const next = await opened!.device.submitThreadTurn({
      thread, clientRequestId: 'fixture-next-turn', body: 'fixture next turn',
    }, scope, AbortSignal.timeout(30_000));
    expect(next).toHaveLength(2);
    expect(JSON.stringify(next?.[1])).toContain('answer after the failed attempt');
    const nextRequestId = `chat-${createHash('sha256')
      .update(JSON.stringify([thread, 'fixture-next-turn'])).digest('hex')}`;
    expect(nextRequestId).not.toBe(requestId);
    expect(opened!.device.scheduledReceiptForScope(nextRequestId, scope)).toMatchObject({
      requestId: nextRequestId, targetDeviceId: scope.deviceId,
    });
    expect(gateway.requests).toHaveLength(2);
  } finally {
    await opened?.close();
    await gateway.close();
  }
}, 60_000);
