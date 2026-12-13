// This standalone Bun fixture boots the same engine registration as its CLI host.
import '../../src/runtime/configure-drizzle-solid';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { PodChatKitStore } from '../../src/api/chatkit/pod-store';
import { openLocalPiDevice, type OpenLocalPiDeviceOptions } from '../../src/api/runs/openLocalPiDevice';
import type { LocalPiRunDevice } from '../../src/api/runs/LocalPiRunDevice';
import { loginWithClientCredentials } from '../integration/helpers/solidAccount';

const MODEL = 'fixture-native-approval-model';
const GATEWAY = 'http://127.0.0.1:3000/v1';

async function startOwner() {
  const input = JSON.parse(readFileSync(0, 'utf8')) as {
    credentials: Parameters<typeof loginWithClientCredentials>[0];
    scope: OpenLocalPiDeviceOptions['scope'];
    storageRoot: string;
    turn: Parameters<LocalPiRunDevice['startThread']>[0];
    gatewayUrl: string;
  };
  const origin = new URL(input.gatewayUrl);
  const podRoot = new URL(input.scope.podIri);
  assert(origin.protocol === 'http:' && origin.hostname === '127.0.0.1' && origin.port && !origin.username && !origin.password);
  assert(podRoot.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(podRoot.hostname));
  assert.equal(input.credentials.podUrl, input.scope.podIri);
  assert.equal(input.credentials.webId, input.scope.webId);
  const session = await loginWithClientCredentials(input.credentials);
  const pod = new PodChatKitStore({});
  const context = await pod.createTrustedContext({ webId: input.scope.webId, podUrl: input.scope.podIri, fetch: session.fetch });
  const writer = await openLocalPiDevice({
    storageRoot: input.storageRoot,
    scope: input.scope,
    pod: {
      createRunApprovalSource: pod.createRunApprovalSource.bind(pod),
      isProjectedRunCancellationRequested: pod.isProjectedRunCancellationRequested.bind(pod),
      syncNextLocalRunProjection: pod.syncNextLocalRunProjection.bind(pod),
    },
    async resolvePodContext() { return context; },
    gateway: {
      canonicalBaseUrl: GATEWAY,
      runtimeBaseUrl: GATEWAY,
      modelIds: [MODEL],
      defaultModelId: MODEL,
      async resolveInvocation() { return { baseUrl: GATEWAY, apiKey: 'fixture-invocation' }; },
      async fetch(input, init) {
        const request = new Request(input, init);
        const original = new URL(request.url);
        assert.equal(original.origin, new URL(GATEWAY).origin);
        assert.equal(original.pathname, '/v1/chat/completions');
        const target = new URL(original.pathname + original.search, origin);
        return fetch(target, {
          method: request.method,
          headers: request.headers,
          body: await request.text(),
          signal: request.signal,
          redirect: 'error',
        });
      },
    },
  }, () => import('../../src/api/runs/PiDurableDeviceModule'));
  assert(writer, 'fixture writer unavailable');
  try {
    writer.device.startThread(input.turn, input.scope);
    process.stdout.write('takeover-owner-started\n');
    const deadline = Date.now() + 35_000;
    while (Date.now() < deadline) {
      await writer.device.syncProjection().catch(() => undefined);
      await writer.device.reconcileApprovals().catch(() => undefined);
      await delay(100);
    }
    throw new Error('fixture owner timed out before termination');
  } finally {
    await writer.close();
  }
}

void startOwner().catch(error => {
  process.stderr.write('takeover-owner-error ' + (error instanceof Error ? error.name : 'unknown') + '\n');
  process.exitCode = 1;
});
